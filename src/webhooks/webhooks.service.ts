import { Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import {
  WebhookProcessingFailedException,
  WebhookSignatureInvalidException,
} from '../common/exceptions';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import { FundingService } from '../funding/funding.service';
import type {
  NormalizedWebhookEvent,
  ProviderName,
} from '../payments/payment-provider.interface';
import { PaymentProviderRegistry } from '../payments/payment-provider.registry';
import { WithdrawalsService } from '../withdrawals/withdrawals.service';
import {
  WebhookEventsRepository,
  type WebhookEventRecord,
} from './webhook-events.repository';

export type WebhookOutcome =
  | 'PROCESSED'
  | 'DUPLICATE'
  | 'IGNORED'
  | 'IN_FLIGHT'
  | 'DEAD_LETTER'
  | 'FAILED';

export interface WebhookHandlingResult {
  outcome: WebhookOutcome;
  eventId: string;
  eventType: string;
}

/**
 * Provider webhook ingestion.
 *
 * The order of operations is the whole design, and it is deliberate:
 *
 *   1. Verify the signature against the **raw** bytes. Nothing else happens
 *      until this passes — an unverified webhook is an unauthenticated request
 *      to move money, and treating it as anything else is the single most
 *      expensive mistake available in this domain.
 *   2. Record the event *and claim it* in one upsert. Persisting before
 *      processing means a crash mid-handler leaves evidence, and gives
 *      reconciliation something to replay from.
 *   3. Process inside one transaction, then mark the claim terminal.
 *
 * Deduplication is on "finished with this event", not "seen this event". That
 * distinction is the whole point: providers redeliver precisely *because* we
 * failed, so answering a redelivery with 200 because we recognise the id is how
 * a customer ends up never being credited. Only PROCESSED, IGNORED and
 * DEAD_LETTER are duplicates; RECEIVED and FAILED are retryable.
 *
 * Handlers remain independently idempotent, so a redelivery that races a stale
 * lease takeover cannot double-post: intents and payouts are re-read
 * `FOR UPDATE` and skipped when already final, and ledger references are derived
 * rather than generated, so a second posting collides with the UNIQUE index.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly providers: PaymentProviderRegistry,
    private readonly funding: FundingService,
    private readonly withdrawals: WithdrawalsService,
    private readonly events: WebhookEventsRepository,
    private readonly audit: AuditService,
  ) {}

  async handle(
    providerName: ProviderName,
    rawBody: Buffer,
    headers: Record<string, unknown>,
  ): Promise<WebhookHandlingResult> {
    const provider = this.providers.get(providerName);

    if (!provider.verifySignature(rawBody, headers)) {
      this.logger.warn(
        `Rejected a ${providerName} webhook with an invalid signature`,
      );

      // Recorded detached, and *without* the payload: an unverified body is
      // attacker-controlled and does not belong in a table other code trusts.
      await this.audit.recordDetached({
        event: 'webhook.rejected',
        actorType: 'ANONYMOUS',
        entityType: 'webhook',
        entityId: `${providerName}:unverified`,
        action: 'REJECT',
        metadata: { provider: providerName, reason: 'INVALID_SIGNATURE' },
      });

      throw new WebhookSignatureInvalidException(providerName);
    }

    const payload = parseJson(rawBody);
    const event = provider.parseWebhook(payload);

    const claim = await this.events.claim({
      provider: event.provider,
      eventId: event.eventId,
      eventType: event.eventType,
      reference: event.reference,
      payload: event.raw,
      signature: signatureOf(headers),
    });

    if (!claim.claimed) {
      const outcome: WebhookOutcome =
        claim.reason === 'IN_FLIGHT'
          ? 'IN_FLIGHT'
          : claim.reason === 'DEAD_LETTER'
            ? 'DEAD_LETTER'
            : 'DUPLICATE';

      this.logger.log(
        `${providerName} event ${event.eventId} not claimed (${claim.reason})`,
      );

      await this.audit.recordDetached({
        event: 'webhook.duplicate',
        actorType: 'PROVIDER',
        entityType: 'webhook',
        entityId: `${event.provider}:${event.eventId}`,
        action: 'REJECT',
        metadata: { reason: claim.reason, eventType: event.eventType },
      });

      return { outcome, eventId: event.eventId, eventType: event.eventType };
    }

    return this.process(claim.claimed, event);
  }

  /**
   * Runs a claimed event's handler and settles its terminal state.
   *
   * Shared by live delivery and by the retry worker, so a replayed event goes
   * down exactly the same code path — a retry mechanism that processes events
   * differently from the original delivery is a second implementation to get
   * wrong.
   */
  async process(
    record: WebhookEventRecord,
    event: NormalizedWebhookEvent,
  ): Promise<WebhookHandlingResult> {
    if (event.kind === 'UNKNOWN') {
      await this.events.markTerminal(record.id, 'IGNORED');
      return {
        outcome: 'IGNORED',
        eventId: event.eventId,
        eventType: event.eventType,
      };
    }

    try {
      const entryReference = await this.db.transaction((tx) =>
        this.dispatch(tx, event),
      );
      await this.events.markTerminal(record.id, 'PROCESSED');

      await this.audit.recordDetached({
        event: 'webhook.processed',
        actorType: 'PROVIDER',
        entityType: 'webhook',
        entityId: `${event.provider}:${event.eventId}`,
        action: 'EXECUTE',
        entryReference,
        metadata: {
          eventType: event.eventType,
          reference: event.reference,
          attempts: record.attempts,
        },
      });

      return {
        outcome: 'PROCESSED',
        eventId: event.eventId,
        eventType: event.eventType,
      };
    } catch (error) {
      /**
       * The event is left FAILED with the reason attached and a backoff, so both
       * the provider's own retry schedule and our worker can drive it forward.
       * It is never deleted: an event nobody can see is an event nobody can fix.
       */
      const outcome = await this.events.markFailed(
        record.id,
        describe(error),
        this.config.WEBHOOK_MAX_ATTEMPTS,
      );

      this.logger.error(
        `Failed to process ${event.provider} event ${event.eventId} ` +
          `(attempt ${outcome.attempts}, now ${outcome.status}): ${describe(error)}`,
      );

      await this.audit.recordDetached({
        event:
          outcome.status === 'DEAD_LETTER'
            ? 'webhook.dead_lettered'
            : 'webhook.failed',
        actorType: 'PROVIDER',
        entityType: 'webhook',
        entityId: `${event.provider}:${event.eventId}`,
        action: 'REJECT',
        metadata: {
          eventType: event.eventType,
          reference: event.reference,
          attempts: outcome.attempts,
          error: describe(error),
        },
      });

      /**
       * Re-thrown as a 500 regardless of what the handler raised. A handler's
       * natural 404 or 422 would tell the provider to stop retrying an event
       * that is very likely to succeed on the next attempt — the underlying
       * cause is preserved in the log line above and on the stored event, but
       * the wire status has to say "come back".
       */
      throw new WebhookProcessingFailedException(event.eventId, {
        attempts: outcome.attempts,
        status: outcome.status,
      });
    }
  }

  /** Re-normalises a stored payload so a retry runs the original handler. */
  async replay(record: WebhookEventRecord): Promise<WebhookHandlingResult> {
    const provider = this.providers.get(record.provider);
    const event = provider.parseWebhook(record.payload);
    return this.process(record, event);
  }

  private async dispatch(
    tx: SqlExecutor,
    event: NormalizedWebhookEvent,
  ): Promise<string | undefined> {
    if (!event.reference) {
      this.logger.warn(
        `${event.provider} event ${event.eventId} carries no reference; nothing to match`,
      );
      return undefined;
    }

    switch (event.kind) {
      case 'CHARGE_SUCCEEDED': {
        const result = await this.funding.creditFromCharge(tx, {
          reference: event.reference,
          provider: event.provider,
          providerReference: event.providerReference,
          amount: event.amount,
        });
        return result.entryReference;
      }

      case 'CHARGE_FAILED':
        await this.funding.markFailed(tx, event.reference, event.failureReason);
        return undefined;

      case 'PAYOUT_SUCCEEDED':
        await this.withdrawals.settle(
          tx,
          event.reference,
          event.providerReference,
        );
        return undefined;

      case 'PAYOUT_FAILED':
      case 'PAYOUT_REVERSED':
        await this.withdrawals.reverse(
          event.reference,
          event.failureReason ?? `Provider reported ${event.eventType}`,
          tx,
        );
        return undefined;

      default:
        return undefined;
    }
  }

  /** Events left FAILED or dead-lettered, for a replay tool or a dashboard. */
  async listFailed(limit = 50) {
    const [failed, dead] = await Promise.all([
      this.events.list({ status: 'FAILED' }, limit),
      this.events.list({ status: 'DEAD_LETTER' }, limit),
    ]);

    return [...failed, ...dead]
      .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
      .slice(0, limit)
      .map((row) => ({
        id: row.id,
        provider: row.provider,
        eventId: row.eventId,
        eventType: row.eventType,
        reference: row.reference,
        status: row.status,
        attempts: row.attempts,
        deliveries: row.deliveries,
        error: row.error,
        receivedAt: row.receivedAt,
        nextAttemptAt: row.nextAttemptAt,
      }));
  }
}

function parseJson(rawBody: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function signatureOf(headers: Record<string, unknown>): string | undefined {
  const value = headers['x-paystack-signature'] ?? headers['verif-hash'];
  return typeof value === 'string' ? value : undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
