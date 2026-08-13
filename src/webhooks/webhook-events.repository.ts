import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../database/database.service';
import type { ProviderName } from '../payments/payment-provider.interface';

export type WebhookStatus =
  | 'RECEIVED'
  | 'PROCESSING'
  | 'PROCESSED'
  | 'IGNORED'
  | 'FAILED'
  | 'DEAD_LETTER';

export interface WebhookEventRecord {
  id: string;
  provider: ProviderName;
  eventId: string;
  eventType: string;
  reference?: string;
  status: WebhookStatus;
  /** Processing attempts. Drives backoff and the dead-letter threshold. */
  attempts: number;
  /** Deliveries received from the provider, duplicates included. */
  deliveries: number;
  error?: string;
  payload: Record<string, unknown>;
  receivedAt: Date;
  nextAttemptAt?: Date;
}

export interface ClaimResult {
  /** The event row, when this caller won the right to process it. */
  claimed?: WebhookEventRecord;
  /** Why the claim was refused, when it was. */
  reason?: 'ALREADY_PROCESSED' | 'IN_FLIGHT' | 'DEAD_LETTER';
}

/**
 * How long a processing claim is honoured before another delivery may take it.
 *
 * Sized well above the slowest realistic handler (a handful of statements in one
 * transaction) but well below a provider's redelivery schedule, so the common
 * case is never a contended takeover.
 */
const PROCESSING_LEASE_SECONDS = 120;

/** Retry schedule for the background worker: ~1m, 5m, 25m, 2h, 10h. */
const BACKOFF_BASE_SECONDS = 60;
const BACKOFF_FACTOR = 5;

@Injectable()
export class WebhookEventsRepository {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Records the event and claims the right to process it, in one statement.
   *
   * This is the fix for the most expensive bug the previous design had: dedupe
   * used to mean "have I seen this event id", so an event that failed once was
   * answered 200 on every subsequent redelivery and never processed again. A
   * customer whose `charge.success` hit a transient database error was never
   * credited, and the provider stopped retrying because we kept saying OK.
   *
   * Dedupe now means "have I *finished* with this event". A row that is
   * RECEIVED or FAILED is retryable and gets claimed; one that is PROCESSED,
   * IGNORED or DEAD_LETTER is genuinely a duplicate; one that is PROCESSING is
   * either in flight elsewhere or holds a stale lease from a process that died,
   * in which case it may be taken over.
   *
   * Doing it as a single INSERT ... ON CONFLICT DO UPDATE ... RETURNING is what
   * makes it safe under concurrent redelivery: the row lock taken by the upsert
   * serialises two simultaneous deliveries of the same event, and exactly one
   * of them sees a returned row.
   */
  async claim(input: {
    provider: ProviderName;
    eventId: string;
    eventType: string;
    reference?: string;
    payload: Record<string, unknown>;
    signature?: string;
  }): Promise<ClaimResult> {
    const { rows } = await this.db.query<EventRow>(
      `INSERT INTO webhook_events
         (provider, event_id, event_type, reference, payload, signature,
          status, attempts, processing_started_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'PROCESSING', 1, now())
       ON CONFLICT (provider, event_id) DO UPDATE
          SET attempts              = webhook_events.attempts + 1,
              deliveries            = webhook_events.deliveries + 1,
              status                = 'PROCESSING',
              processing_started_at = now(),
              next_attempt_at       = NULL
        WHERE webhook_events.status IN ('RECEIVED', 'FAILED')
           OR (webhook_events.status = 'PROCESSING'
               AND webhook_events.processing_started_at
                   < now() - ($7::text || ' seconds')::interval)
       RETURNING id, provider, event_id, event_type, reference, status,
                 attempts, deliveries, error, payload, received_at, next_attempt_at`,
      [
        input.provider,
        input.eventId,
        input.eventType,
        input.reference ?? null,
        JSON.stringify(input.payload),
        input.signature ?? null,
        String(PROCESSING_LEASE_SECONDS),
      ],
    );

    if (rows[0]) return { claimed: mapRow(rows[0]) };

    // No row came back: the conflicting row exists but was not claimable. The
    // delivery still happened and is still worth counting — a provider
    // redelivering an event forty times is a signal even when every one of
    // those deliveries is correctly a no-op.
    await this.db
      .query(
        `UPDATE webhook_events SET deliveries = deliveries + 1
          WHERE provider = $1 AND event_id = $2`,
        [input.provider, input.eventId],
      )
      .catch(() => undefined);

    // Read it back to report *why* the claim was refused, which is the
    // difference between "already credited" and "another worker has it".
    const existing = await this.find(input.provider, input.eventId);

    if (!existing) return { reason: 'IN_FLIGHT' };
    if (existing.status === 'DEAD_LETTER') return { reason: 'DEAD_LETTER' };
    if (existing.status === 'PROCESSING') return { reason: 'IN_FLIGHT' };
    return { reason: 'ALREADY_PROCESSED' };
  }

  async find(
    provider: ProviderName,
    eventId: string,
  ): Promise<WebhookEventRecord | undefined> {
    const { rows } = await this.db.query<EventRow>(
      `SELECT id, provider, event_id, event_type, reference, status, attempts, deliveries,
              error, payload, received_at, next_attempt_at
         FROM webhook_events
        WHERE provider = $1 AND event_id = $2`,
      [provider, eventId],
    );
    return rows[0] ? mapRow(rows[0]) : undefined;
  }

  async findById(id: string): Promise<WebhookEventRecord | undefined> {
    const { rows } = await this.db.query<EventRow>(
      `SELECT id, provider, event_id, event_type, reference, status, attempts, deliveries,
              error, payload, received_at, next_attempt_at
         FROM webhook_events
        WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapRow(rows[0]) : undefined;
  }

  async markTerminal(
    id: string,
    status: 'PROCESSED' | 'IGNORED',
  ): Promise<void> {
    await this.db.query(
      `UPDATE webhook_events
          SET status = $2, error = NULL, processed_at = now(),
              processing_started_at = NULL, next_attempt_at = NULL
        WHERE id = $1`,
      [id, status],
    );
  }

  /**
   * Records a failed attempt and schedules the next one.
   *
   * Past `maxAttempts` the event is dead-lettered rather than retried forever.
   * A permanently failing webhook is a bug or a data problem, and hammering it
   * every minute buries the signal that it needs a human.
   */
  async markFailed(
    id: string,
    error: string,
    maxAttempts: number,
  ): Promise<{ status: 'FAILED' | 'DEAD_LETTER'; attempts: number }> {
    const { rows } = await this.db.query<{ status: string; attempts: number }>(
      `UPDATE webhook_events
          SET status = CASE WHEN attempts >= $3::int THEN 'DEAD_LETTER' ELSE 'FAILED' END,
              error  = $2,
              processing_started_at = NULL,
              processed_at = CASE WHEN attempts >= $3::int THEN now() ELSE processed_at END,
              next_attempt_at = CASE
                WHEN attempts >= $3::int THEN NULL
                ELSE now() + (
                  ($4::int * power($5::numeric, LEAST(attempts, 6) - 1))::int::text
                  || ' seconds'
                )::interval
              END
        WHERE id = $1
       RETURNING status, attempts`,
      [
        id,
        error.slice(0, 2000),
        maxAttempts,
        BACKOFF_BASE_SECONDS,
        BACKOFF_FACTOR,
      ],
    );

    return {
      status: (rows[0]?.status as 'FAILED' | 'DEAD_LETTER') ?? 'FAILED',
      attempts: Number(rows[0]?.attempts ?? 0),
    };
  }

  /** Events whose backoff has elapsed, for the retry worker. */
  async dueForRetry(limit: number): Promise<WebhookEventRecord[]> {
    const { rows } = await this.db.query<EventRow>(
      `SELECT id, provider, event_id, event_type, reference, status, attempts, deliveries,
              error, payload, received_at, next_attempt_at
         FROM webhook_events
        WHERE status = 'FAILED'
          AND next_attempt_at IS NOT NULL
          AND next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT $1`,
      [limit],
    );
    return rows.map(mapRow);
  }

  async list(
    filter: { status?: WebhookStatus; provider?: ProviderName },
    limit = 50,
  ): Promise<WebhookEventRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.provider) {
      params.push(filter.provider);
      conditions.push(`provider = $${params.length}`);
    }
    params.push(limit);

    const { rows } = await this.db.query<EventRow>(
      `SELECT id, provider, event_id, event_type, reference, status, attempts, deliveries,
              error, payload, received_at, next_attempt_at
         FROM webhook_events
        ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
        ORDER BY received_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map(mapRow);
  }

  /**
   * Returns a dead-lettered or failed event to the retry queue.
   *
   * Deliberately does not clear `attempts`: the count is evidence of how much
   * trouble the event has already caused, and resetting it would let a
   * genuinely broken event cycle through the dead-letter threshold repeatedly.
   */
  async requeue(id: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE webhook_events
          SET status = 'RECEIVED', next_attempt_at = now(),
              processing_started_at = NULL
        WHERE id = $1 AND status IN ('FAILED', 'DEAD_LETTER')`,
      [id],
    );
    return rowCount > 0;
  }
}

interface EventRow {
  id: string;
  provider: ProviderName;
  event_id: string;
  event_type: string;
  reference: string | null;
  status: WebhookStatus;
  attempts: number | string;
  deliveries: number | string;
  error: string | null;
  payload: Record<string, unknown>;
  received_at: Date;
  next_attempt_at: Date | null;
}

function mapRow(row: EventRow): WebhookEventRecord {
  return {
    id: row.id,
    provider: row.provider,
    eventId: row.event_id,
    eventType: row.event_type,
    reference: row.reference ?? undefined,
    status: row.status,
    attempts: Number(row.attempts),
    deliveries: Number(row.deliveries),
    error: row.error ?? undefined,
    payload: row.payload ?? {},
    receivedAt: new Date(row.received_at),
    nextAttemptAt: row.next_attempt_at
      ? new Date(row.next_attempt_at)
      : undefined,
  };
}
