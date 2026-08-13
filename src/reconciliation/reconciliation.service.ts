import { Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import { Money } from '../common/money';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { FundingService } from '../funding/funding.service';
import { LedgerService } from '../ledger/ledger.service';
import type {
  PaymentProvider,
  ProviderName,
  ProviderTransactionStatus,
} from '../payments/payment-provider.interface';
import { PaymentProviderRegistry } from '../payments/payment-provider.registry';
import { WithdrawalsService } from '../withdrawals/withdrawals.service';
import { DiscrepanciesRepository } from './discrepancies.repository';
import type {
  Discrepancy,
  DiscrepancyInput,
  ReconciliationReport,
  ReconciliationScope,
} from './reconciliation.types';

interface StaleIntentRow {
  id: string;
  reference: string;
  wallet_id: string;
  amount: string;
  currency: string;
  provider: ProviderName;
  status: string;
  created_at: Date;
}

interface StalePayoutRow {
  id: string;
  reference: string;
  amount: string;
  total_debited: string;
  currency: string;
  provider: ProviderName;
  status: string;
  created_at: Date;
}

/**
 * Reconciliation: comparing what we believe against what the provider says.
 *
 * Everything else in this service is driven by webhooks, and webhooks are the
 * one part of the system nobody controls. They get dropped, delayed past a
 * provider's own retry budget, and delivered for transactions we have no record
 * of. Waiting for a webhook that is never coming is not a recovery strategy, so
 * this component *pulls*.
 *
 * Two rules shape all of it:
 *
 *   1. **Heal only in the direction the money already went.** A charge the
 *      provider confirms as settled is credited, because the money genuinely
 *      exists and the customer is owed it. Nothing here ever debits a customer
 *      to correct our own bookkeeping, and nothing silently rewrites a balance:
 *      every correction is an ordinary posting through the normal service path,
 *      with the same idempotency guards a webhook would hit.
 *
 *   2. **Never resolve a disagreement about an amount.** If the provider and the
 *      ledger disagree on how much moved, the reconciler records both figures
 *      and stops. Guessing which one is right is how a reconciliation tool turns
 *      a discrepancy into a loss.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly providers: PaymentProviderRegistry,
    private readonly funding: FundingService,
    private readonly withdrawals: WithdrawalsService,
    private readonly ledger: LedgerService,
    private readonly discrepancies: DiscrepanciesRepository,
    private readonly audit: AuditService,
  ) {}

  async run(
    scope: ReconciliationScope = 'ALL',
    currency = this.config.DEFAULT_CURRENCY,
  ): Promise<ReconciliationReport> {
    const startedAt = new Date();
    const runId = await this.discrepancies.startRun(scope, currency);

    await this.audit.recordDetached({
      event: 'reconciliation.started',
      actorType: 'SYSTEM',
      entityType: 'reconciliation_run',
      entityId: runId,
      action: 'EXECUTE',
      metadata: { scope, currency },
    });

    const found: Discrepancy[] = [];
    let checked = 0;
    let healed = 0;

    try {
      if (scope === 'ALL' || scope === 'LEDGER') {
        const ledgerResult = await this.reconcileLedger(runId, currency);
        checked += ledgerResult.checked;
        found.push(...ledgerResult.discrepancies);
      }

      if (scope === 'ALL' || scope === 'FUNDING') {
        const fundingResult = await this.reconcileFunding(runId, currency);
        checked += fundingResult.checked;
        healed += fundingResult.healed;
        found.push(...fundingResult.discrepancies);
      }

      if (scope === 'ALL' || scope === 'PAYOUTS') {
        const payoutResult = await this.reconcilePayouts(runId, currency);
        checked += payoutResult.checked;
        healed += payoutResult.healed;
        found.push(...payoutResult.discrepancies);
      }

      await this.discrepancies.finishRun(runId, {
        status: 'COMPLETED',
        checked,
        discrepancies: found.length,
        healed,
      });

      await this.audit.recordDetached({
        event: 'reconciliation.completed',
        actorType: 'SYSTEM',
        entityType: 'reconciliation_run',
        entityId: runId,
        action: 'EXECUTE',
        metadata: { scope, currency, checked, found: found.length, healed },
      });

      if (found.length > 0) {
        this.logger.warn(
          `Reconciliation ${runId}: ${found.length} discrepancy(ies) across ${checked} record(s), ${healed} healed`,
        );
      }

      return {
        runId,
        scope,
        currency,
        checked,
        discrepancies: found,
        healed,
        startedAt,
        finishedAt: new Date(),
      };
    } catch (error) {
      await this.discrepancies.finishRun(runId, {
        status: 'FAILED',
        checked,
        discrepancies: found.length,
        healed,
        error: describe(error),
      });
      throw error;
    }
  }

  // -- ledger ---------------------------------------------------------------

  /**
   * The internal check: recompute every balance from the journal and prove the
   * trial balance still balances.
   *
   * This needs no provider and is the cheapest possible early warning that
   * something has gone structurally wrong. A drift here is never "eventual
   * consistency catching up" — the balance is written in the same transaction as
   * the line that moves it, so a mismatch means corruption.
   */
  private async reconcileLedger(
    runId: string,
    currency: string,
  ): Promise<{ checked: number; discrepancies: Discrepancy[] }> {
    const discrepancies: Discrepancy[] = [];

    const drift = await this.ledger.detectDrift(this.db.executor);
    for (const account of drift) {
      discrepancies.push(
        await this.record(
          {
            kind: 'BALANCE_RECONCILIATION_ERROR',
            entityType: 'account',
            entityId: account.accountId,
            expected: { journalBalance: 'recomputed from ledger_lines' },
            actual: { difference: account.difference, code: account.code },
            detail:
              `Stored balance for ${account.code} differs from the journal by ` +
              `${account.difference} minor units. The ledger is the source of truth; ` +
              'the stored balance must not be corrected without investigation.',
          },
          runId,
        ),
      );
    }

    const trialBalance = await this.ledger.trialBalance(
      this.db.executor,
      currency,
    );

    if (!trialBalance.balanced) {
      discrepancies.push(
        await this.record(
          {
            kind: 'BALANCE_RECONCILIATION_ERROR',
            entityType: 'trial_balance',
            entityId: currency,
            expected: { debits: trialBalance.totalDebits.toDb() },
            actual: { credits: trialBalance.totalCredits.toDb() },
            detail:
              `Trial balance for ${currency} does not balance: debits ` +
              `${trialBalance.totalDebits.format()} vs credits ${trialBalance.totalCredits.format()}. ` +
              'The service should stop accepting money until this is understood.',
          },
          runId,
        ),
      );
    }

    return { checked: trialBalance.rows.length, discrepancies };
  }

  // -- funding --------------------------------------------------------------

  private async reconcileFunding(
    runId: string,
    currency: string,
  ): Promise<{ checked: number; healed: number; discrepancies: Discrepancy[] }> {
    const discrepancies: Discrepancy[] = [];
    let healed = 0;

    const { rows } = await this.db.query<StaleIntentRow>(
      `SELECT id, reference, wallet_id, amount, currency, provider, status, created_at
         FROM payment_intents
        WHERE status = 'PENDING'
          AND currency = $1
          AND created_at < now() - ($2::text || ' milliseconds')::interval
        ORDER BY created_at
        LIMIT $3`,
      [
        currency,
        String(this.config.RECONCILIATION_STALE_AFTER_MS),
        this.config.RECONCILIATION_BATCH,
      ],
    );

    for (const intent of rows) {
      const provider = this.providers.get(intent.provider);
      const remote = await this.lookup(provider, 'charge', intent.reference);

      if (!remote) {
        // The adapter cannot answer, so nothing is known and nothing is
        // claimed. Recording a discrepancy here would be inventing one.
        continue;
      }

      const expected = Money.fromDb(intent.amount, intent.currency);

      if (!remote.found || remote.status === 'UNKNOWN') {
        discrepancies.push(
          await this.record(
            {
              kind: 'STALE_PENDING',
              entityType: 'payment_intent',
              entityId: intent.reference,
              expected: { status: 'SUCCEEDED or FAILED', amount: expected.toDb() },
              actual: { providerStatus: remote.status, found: remote.found },
              detail:
                `Funding intent ${intent.reference} has been PENDING since ` +
                `${intent.created_at.toISOString()} and ${intent.provider} has no ` +
                'settled record of it. Most likely an abandoned checkout.',
            },
            runId,
          ),
        );
        continue;
      }

      if (remote.status === 'FAILED') {
        await this.db.transaction((tx) =>
          this.funding.markFailed(
            tx,
            intent.reference,
            remote.failureReason ?? 'Provider reports the charge failed',
          ),
        );
        healed += 1;
        continue;
      }

      if (remote.status !== 'SUCCEEDED') continue;

      // The provider says the money arrived and we never heard about it. This
      // is the case that costs a customer real money if nobody looks.
      const currencyMatches =
        (remote.currency ?? intent.currency) === intent.currency;

      if (!currencyMatches) {
        discrepancies.push(
          await this.record(
            {
              kind: 'CURRENCY_MISMATCH',
              entityType: 'payment_intent',
              entityId: intent.reference,
              expected: { currency: intent.currency },
              actual: { currency: remote.currency },
              detail:
                `${intent.provider} settled ${intent.reference} in ${remote.currency} ` +
                `against an intent denominated in ${intent.currency}. Not credited: ` +
                'crediting across currencies needs an explicit FX decision.',
            },
            runId,
          ),
        );
        continue;
      }

      if (remote.amount && !remote.amount.equals(expected)) {
        /**
         * Deliberately *not* healed. The webhook path credits what actually
         * settled, because a live event is the provider's own statement about a
         * specific movement. A reconciliation sweep is a weaker signal — it can
         * be reading a different charge that reused the reference — so a
         * disagreement about the amount stops here and waits for a human.
         */
        discrepancies.push(
          await this.record(
            {
              kind: 'AMOUNT_MISMATCH',
              entityType: 'payment_intent',
              entityId: intent.reference,
              expected: { amount: expected.toDb(), currency: intent.currency },
              actual: {
                amount: remote.amount.toDb(),
                currency: remote.currency,
              },
              detail:
                `${intent.provider} reports ${remote.amount.format()} settled against ` +
                `an intent for ${expected.format()}. Not credited automatically.`,
            },
            runId,
          ),
        );
        continue;
      }

      const discrepancy = await this.record(
        {
          kind: 'MISSING_WEBHOOK',
          entityType: 'payment_intent',
          entityId: intent.reference,
          expected: { status: 'SUCCEEDED', amount: expected.toDb() },
          actual: { providerStatus: remote.status },
          detail:
            `${intent.provider} confirms ${intent.reference} settled but no webhook ` +
            'was ever processed. Crediting from the provider record.',
        },
        runId,
      );

      try {
        const result = await this.db.transaction((tx) =>
          this.funding.creditFromCharge(tx, {
            reference: intent.reference,
            provider: intent.provider,
            providerReference: remote.providerReference,
            amount: remote.amount,
          }),
        );

        if (result.credited) {
          healed += 1;
          await this.discrepancies.heal(
            discrepancy.id,
            'Credited from provider confirmation after missing webhook',
            result.entryReference,
          );

          await this.audit.recordDetached({
            event: 'reconciliation.healed',
            actorType: 'SYSTEM',
            entityType: 'payment_intent',
            entityId: intent.reference,
            action: 'EXECUTE',
            entryReference: result.entryReference,
            metadata: { kind: 'MISSING_WEBHOOK', provider: intent.provider },
          });
        }
      } catch (error) {
        this.logger.error(
          `Could not heal funding ${intent.reference}: ${describe(error)}`,
        );
      }

      discrepancies.push(discrepancy);
    }

    return { checked: rows.length, healed, discrepancies };
  }

  // -- payouts --------------------------------------------------------------

  private async reconcilePayouts(
    runId: string,
    currency: string,
  ): Promise<{ checked: number; healed: number; discrepancies: Discrepancy[] }> {
    const discrepancies: Discrepancy[] = [];
    let healed = 0;

    const { rows } = await this.db.query<StalePayoutRow>(
      `SELECT id, reference, amount, total_debited, currency, provider, status, created_at
         FROM payouts
        WHERE status IN ('PENDING', 'PROCESSING')
          AND currency = $1
          AND created_at < now() - ($2::text || ' milliseconds')::interval
        ORDER BY created_at
        LIMIT $3`,
      [
        currency,
        String(this.config.RECONCILIATION_STALE_AFTER_MS),
        this.config.RECONCILIATION_BATCH,
      ],
    );

    for (const payout of rows) {
      const provider = this.providers.get(payout.provider);
      const remote = await this.lookup(provider, 'payout', payout.reference);
      if (!remote) continue;

      const amount = Money.fromDb(payout.amount, payout.currency);

      if (!remote.found) {
        /**
         * We reserved the customer's funds for a payout the provider has never
         * heard of — the create call was lost in flight. The funds are sitting
         * in payouts-in-flight where the customer cannot spend them, which is
         * why this is worth surfacing rather than leaving to time out.
         *
         * Not auto-reversed: an "unknown" answer can also mean read-after-write
         * lag at the provider, and reversing a payout that is about to land
         * would credit a customer for money that left the building.
         */
        discrepancies.push(
          await this.record(
            {
              kind: 'UNKNOWN_REFERENCE',
              entityType: 'payout',
              entityId: payout.reference,
              expected: { amount: amount.toDb(), status: payout.status },
              actual: { providerStatus: 'not found' },
              detail:
                `${payout.provider} has no record of payout ${payout.reference}, ` +
                `reserved since ${payout.created_at.toISOString()}. Customer funds are ` +
                'held in payouts-in-flight; confirm with the provider before reversing.',
            },
            runId,
          ),
        );
        continue;
      }

      if (remote.status === 'SUCCEEDED') {
        const discrepancy = await this.record(
          {
            kind: 'MISSING_WEBHOOK',
            entityType: 'payout',
            entityId: payout.reference,
            expected: { status: 'SUCCEEDED' },
            actual: { localStatus: payout.status },
            detail:
              `${payout.provider} confirms payout ${payout.reference} settled but no ` +
              'webhook was processed. Settling from the provider record.',
          },
          runId,
        );

        try {
          const result = await this.db.transaction((tx) =>
            this.withdrawals.settle(
              tx,
              payout.reference,
              remote.providerReference,
            ),
          );
          if (result.settled) {
            healed += 1;
            await this.discrepancies.heal(
              discrepancy.id,
              'Settled from provider confirmation after missing webhook',
            );
          }
        } catch (error) {
          this.logger.error(
            `Could not settle payout ${payout.reference}: ${describe(error)}`,
          );
        }

        discrepancies.push(discrepancy);
        continue;
      }

      if (remote.status === 'FAILED') {
        const discrepancy = await this.record(
          {
            kind: 'MISSING_WEBHOOK',
            entityType: 'payout',
            entityId: payout.reference,
            expected: { status: 'FAILED' },
            actual: { localStatus: payout.status },
            detail:
              `${payout.provider} reports payout ${payout.reference} failed but no ` +
              'webhook was processed. Returning the reserved funds to the wallet.',
          },
          runId,
        );

        try {
          const result = await this.withdrawals.reverse(
            payout.reference,
            remote.failureReason ?? 'Provider reports the payout failed',
          );
          if (result.reversed) {
            healed += 1;
            await this.discrepancies.heal(
              discrepancy.id,
              'Reversed from provider confirmation after missing webhook',
            );
          }
        } catch (error) {
          this.logger.error(
            `Could not reverse payout ${payout.reference}: ${describe(error)}`,
          );
        }

        discrepancies.push(discrepancy);
        continue;
      }

      // Still genuinely pending at the provider, but for a long time.
      discrepancies.push(
        await this.record(
          {
            kind: 'STALE_PENDING',
            entityType: 'payout',
            entityId: payout.reference,
            expected: { status: 'SUCCEEDED or FAILED' },
            actual: { providerStatus: remote.status },
            detail:
              `Payout ${payout.reference} has been in flight since ` +
              `${payout.created_at.toISOString()} and ${payout.provider} still reports ` +
              `${remote.status}. Customer funds remain reserved.`,
          },
          runId,
        ),
      );
    }

    return { checked: rows.length, healed, discrepancies };
  }

  // -- internals ------------------------------------------------------------

  /**
   * Provider lookups never abort a sweep.
   *
   * One unreachable provider must not prevent the ledger check, the other
   * provider's records, or the rest of this provider's backlog from being
   * examined. `undefined` means "no information", which is distinct from a
   * negative answer and is treated as such by every caller.
   */
  private async lookup(
    provider: PaymentProvider,
    type: 'charge' | 'payout',
    reference: string,
  ): Promise<ProviderTransactionStatus | undefined> {
    // Called through the provider rather than as a detached function reference,
    // so `this` inside the adapter is the adapter.
    const canLookUp =
      type === 'charge'
        ? provider.fetchCharge !== undefined
        : provider.fetchPayout !== undefined;

    if (!canLookUp) {
      this.logger.debug(
        `${provider.name} cannot look up a ${type}; skipping ${reference}`,
      );
      return undefined;
    }

    try {
      return type === 'charge'
        ? await provider.fetchCharge!(reference)
        : await provider.fetchPayout!(reference);
    } catch (error) {
      this.logger.warn(
        `Provider lookup failed for ${type} ${reference}: ${describe(error)}`,
      );
      return undefined;
    }
  }

  private async record(
    input: DiscrepancyInput,
    runId: string,
  ): Promise<Discrepancy> {
    const discrepancy = await this.discrepancies.open(input, runId);

    await this.audit.recordDetached({
      event: 'reconciliation.discrepancy',
      actorType: 'SYSTEM',
      entityType: input.entityType,
      entityId: input.entityId,
      action: 'REJECT',
      metadata: {
        kind: input.kind,
        severity: discrepancy.severity,
        detail: input.detail,
      },
    });

    return discrepancy;
  }

  // -- read side ------------------------------------------------------------

  listOpen(limit = 100): Promise<Discrepancy[]> {
    return this.discrepancies.list({ status: 'OPEN' }, limit);
  }

  async resolve(
    id: string,
    status: 'RESOLVED' | 'IGNORED',
    note: string,
    actorId: string,
  ): Promise<boolean> {
    const resolved = await this.discrepancies.resolve(id, status, note, actorId);

    if (resolved) {
      await this.audit.recordDetached({
        event: 'discrepancy.resolved',
        actorType: 'ADMIN',
        actorId,
        entityType: 'discrepancy',
        entityId: id,
        action: 'UPDATE',
        metadata: { status, note },
      });
    }

    return resolved;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
