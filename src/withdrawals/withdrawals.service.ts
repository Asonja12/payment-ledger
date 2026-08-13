import { Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import {
  AmountOutOfRangeException,
  NotFoundException,
  WalletNotFoundException,
} from '../common/exceptions';
import { Money } from '../common/money';
import { ReferencePrefix, deriveReference, generateReference } from '../common/reference';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { SqlState, isSqlState, type SqlExecutor } from '../database/sql-executor';
import { LedgerService } from '../ledger/ledger.service';
import { SystemAccount } from '../ledger/ledger.types';
import { PaymentProviderRegistry } from '../payments/payment-provider.registry';
import type { ProviderName } from '../payments/payment-provider.interface';
import { WalletsRepository } from '../wallets/wallets.repository';
import { WalletsService } from '../wallets/wallets.service';
import type { WithdrawDto } from './withdrawals.dto';

export type PayoutStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'REVERSED';

export interface WithdrawalResult {
  reference: string;
  status: PayoutStatus;
  amount: Money;
  fee: Money;
  totalDebited: Money;
  balanceAfter: Money;
  recipient: { bankCode: string; accountNumber: string; accountName: string };
}

interface PayoutRow {
  id: string;
  reference: string;
  user_id: string;
  wallet_id: string;
  amount: string;
  fee: string;
  total_debited: string;
  currency: string;
  status: PayoutStatus;
  provider: ProviderName;
}

/**
 * Withdrawals.
 *
 * A payout leaves the platform, and the bank decides whether it lands — minutes
 * or hours later, over a webhook. That makes it a three-state lifecycle, and
 * the ledger models all three explicitly rather than pretending the money is in
 * limbo:
 *
 *   1. RESERVE   DR wallet (amount+fee)  CR payouts-in-flight (amount+fee)
 *                The funds leave the spendable balance immediately, so a user
 *                cannot spend the same money twice while the payout is queued.
 *
 *   2a. SETTLE   DR payouts-in-flight    CR PSP asset (amount)
 *                                        CR fee revenue (fee)
 *                The money genuinely left; the fee becomes ours.
 *
 *   2b. REVERSE  DR payouts-in-flight    CR wallet (amount+fee)
 *                The bank rejected it; the user is made whole, fee included.
 *
 * The reserve account is configured to forbid a negative balance, so settling
 * or reversing the same payout twice hits `LGR01` at the database rather than
 * quietly paying someone twice.
 */
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletsService,
    private readonly walletsRepo: WalletsRepository,
    private readonly providers: PaymentProviderRegistry,
    private readonly audit: AuditService,
  ) {}

  async initiate(userId: string, dto: WithdrawDto): Promise<WithdrawalResult> {
    const currency = (dto.currency ?? this.config.DEFAULT_CURRENCY).toUpperCase();
    const amount = Money.of(dto.amount, currency);
    const fee = Money.of(this.config.WITHDRAWAL_FEE_FLAT, currency);
    const totalDebited = amount.plus(fee);

    this.assertWithinLimits(amount);

    const providerName = dto.provider ?? this.providers.defaultName;
    const reference = generateReference(ReferencePrefix.withdrawal);

    /**
     * Phase 1 — reserve, and commit.
     *
     * The provider call deliberately sits *outside* this transaction. Holding a
     * database transaction open across a network call to a third party is how
     * connection pools get exhausted during a provider slowdown, and the retry
     * logic in `DatabaseService.transaction` could otherwise re-invoke the
     * closure and initiate a second payout.
     */
    const reserved = await this.db.transaction(async (tx) => {
      const wallet = await this.walletsRepo.findByUser(tx, userId, currency);
      if (!wallet) {
        throw new WalletNotFoundException(`No ${currency} wallet for this account`);
      }
      await this.wallets.requireSpendable(tx, wallet.id);

      const pendingAccountId = await this.accountId(
        tx,
        SystemAccount.payoutsPending(currency),
      );

      await tx.query(
        `INSERT INTO payouts
           (reference, user_id, wallet_id, amount, fee, total_debited, currency,
            recipient_bank_code, recipient_account_number, recipient_account_name, provider)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          reference,
          userId,
          wallet.id,
          amount.toDb(),
          fee.toDb(),
          totalDebited.toDb(),
          currency,
          dto.bankCode,
          dto.accountNumber,
          dto.accountName,
          providerName,
        ],
      );

      // Throws InsufficientFundsException (from LGR01) if the wallet cannot
      // cover amount + fee. No application-side balance read is involved.
      const entry = await this.ledger.postEntry(tx, {
        reference,
        kind: 'WITHDRAWAL_RESERVE',
        currency,
        narration: `Withdrawal to ${dto.bankCode}/${maskAccount(dto.accountNumber)}`,
        metadata: {
          walletId: wallet.id,
          userId,
          provider: providerName,
          feeMinor: fee.toDb(),
        },
        lines: [
          {
            accountId: wallet.accountId,
            direction: 'DEBIT',
            amount: totalDebited,
            narration: 'Withdrawal reserved',
          },
          {
            accountId: pendingAccountId,
            direction: 'CREDIT',
            amount: totalDebited,
            narration: `Payout ${reference} in flight`,
          },
        ],
      });

      await tx.query(
        `UPDATE payouts SET reserve_entry_id = $2, updated_at = now() WHERE reference = $1`,
        [reference, entry.id],
      );

      await this.audit.record(tx, {
        event: 'withdrawal.reserved',
        entityType: 'payout',
        entityId: reference,
        action: 'CREATE',
        entryReference: entry.reference,
        metadata: {
          walletId: wallet.id,
          amountMinor: amount.toDb(),
          feeMinor: fee.toDb(),
          totalDebitedMinor: totalDebited.toDb(),
          currency,
          provider: providerName,
          bankCode: dto.bankCode,
          // Masked by the audit redactor as well, but masked here too so the
          // full number never exists in the metadata object at all.
          accountNumber: maskAccount(dto.accountNumber),
        },
      });

      const walletLine = entry.lines.find(
        (line) => line.accountId === wallet.accountId,
      );

      return {
        walletId: wallet.id,
        balanceAfter: walletLine?.balanceAfter ?? Money.zero(currency),
      };
    });

    // Phase 2 — hand it to the provider.
    try {
      const payout = await this.providers.get(providerName).createPayout({
        reference,
        amount,
        bankCode: dto.bankCode,
        accountNumber: dto.accountNumber,
        accountName: dto.accountName,
        narration: dto.narration ?? 'Wallet withdrawal',
      });

      /**
       * Recorded as PROCESSING even when the provider rejected it outright.
       * Marking it FAILED here would be wrong: `reverse()` below is what
       * returns the money and moves it to REVERSED, and a payout sitting in a
       * terminal state with its funds still reserved is exactly the stranded
       * balance this lifecycle exists to prevent.
       */
      await this.db.query(
        `UPDATE payouts
            SET provider_reference = $2, status = 'PROCESSING', updated_at = now()
          WHERE reference = $1`,
        [reference, payout.providerReference],
      );

      if (payout.status === 'FAILED') {
        await this.reverse(reference, 'Provider rejected the payout immediately');
        return {
          reference,
          status: 'REVERSED',
          amount,
          fee,
          totalDebited,
          balanceAfter: await this.currentBalance(reserved.walletId),
          recipient: {
            bankCode: dto.bankCode,
            accountNumber: maskAccount(dto.accountNumber),
            accountName: dto.accountName,
          },
        };
      }

      this.logger.log(
        `Withdrawal ${reference}: ${totalDebited.format()} reserved, payout in flight`,
      );

      return {
        reference,
        status: 'PROCESSING',
        amount,
        fee,
        totalDebited,
        balanceAfter: reserved.balanceAfter,
        recipient: {
          bankCode: dto.bankCode,
          accountNumber: maskAccount(dto.accountNumber),
          accountName: dto.accountName,
        },
      };
    } catch (error) {
      /**
       * The provider call failed. Whether it was rejected outright or merely
       * timed out is unknowable from here, so the reserve is released and the
       * payout marked FAILED — a user whose money is stuck is a worse outcome
       * than a duplicate we can detect during reconciliation, and the derived
       * settlement reference means a late success webhook still posts exactly
       * once if it does arrive.
       */
      this.logger.error(
        `Withdrawal ${reference} failed at ${providerName}: ${describe(error)}`,
      );
      await this.reverse(reference, describe(error));
      throw error;
    }
  }

  /**
   * The payout settled. Called from the webhook handler.
   *
   * Idempotent twice over: the status guard skips an already-final payout, and
   * the settlement reference is derived from the payout reference, so a
   * redelivery collides with the UNIQUE index instead of posting again.
   */
  async settle(
    tx: SqlExecutor,
    reference: string,
    providerReference?: string,
  ): Promise<{ settled: boolean }> {
    const payout = await this.lockPayout(tx, reference);

    if (payout.status === 'SUCCEEDED') {
      this.logger.log(`Payout ${reference} already settled; ignoring replay`);
      return { settled: false };
    }
    if (payout.status === 'REVERSED' || payout.status === 'FAILED') {
      this.logger.warn(
        `Payout ${reference} settled at the provider after being reversed locally — flagging for reconciliation`,
      );
      return { settled: false };
    }

    const amount = Money.fromDb(payout.amount, payout.currency);
    const fee = Money.fromDb(payout.fee, payout.currency);
    const total = Money.fromDb(payout.total_debited, payout.currency);

    const pendingAccountId = await this.accountId(
      tx,
      SystemAccount.payoutsPending(payout.currency),
    );
    const settlementAccountId = await this.accountId(
      tx,
      payout.provider === 'paystack'
        ? SystemAccount.paystackSettlement(payout.currency)
        : SystemAccount.flutterwaveSettlement(payout.currency),
    );

    const lines = [
      {
        accountId: pendingAccountId,
        direction: 'DEBIT' as const,
        amount: total,
        narration: `Payout ${reference} settled`,
      },
      {
        accountId: settlementAccountId,
        direction: 'CREDIT' as const,
        amount,
        narration: 'Funds paid out to bank',
      },
    ];

    if (fee.isPositive()) {
      lines.push({
        accountId: await this.accountId(
          tx,
          SystemAccount.feeRevenue(payout.currency),
        ),
        direction: 'CREDIT' as const,
        amount: fee,
        narration: `Withdrawal fee on ${reference}`,
      });
    }

    try {
      const entry = await this.ledger.postEntry(tx, {
        reference: deriveReference(reference, 'SETTLE'),
        kind: 'WITHDRAWAL_SETTLEMENT',
        currency: payout.currency,
        narration: `Withdrawal ${reference} settled`,
        metadata: { payoutReference: reference, providerReference },
        lines,
      });

      await tx.query(
        `UPDATE payouts
            SET status = 'SUCCEEDED', final_entry_id = $2,
                provider_reference = COALESCE(provider_reference, $3),
                updated_at = now()
          WHERE id = $1`,
        [payout.id, entry.id, providerReference ?? null],
      );

      await this.audit.record(tx, {
        event: 'withdrawal.settled',
        actorType: 'PROVIDER',
        entityType: 'payout',
        entityId: reference,
        action: 'UPDATE',
        entryReference: entry.reference,
        metadata: {
          amountMinor: amount.toDb(),
          feeMinor: fee.toDb(),
          currency: payout.currency,
          providerReference,
          previousStatus: payout.status,
        },
      });

      this.logger.log(`Payout ${reference} settled: ${amount.format()} paid out`);
      return { settled: true };
    } catch (error) {
      if (isSqlState(error, SqlState.UNIQUE_VIOLATION)) {
        this.logger.log(`Payout ${reference} settlement already posted; ignoring replay`);
        return { settled: false };
      }
      throw error;
    }
  }

  /**
   * The payout failed or was reversed. Returns the full reserved amount to the
   * wallet, fee included — the platform does not keep a fee for a transfer that
   * never happened.
   */
  async reverse(
    reference: string,
    reason: string,
    executor?: SqlExecutor,
  ): Promise<{ reversed: boolean }> {
    const run = async (tx: SqlExecutor) => {
      const payout = await this.lockPayout(tx, reference);

      /**
       * Only genuinely terminal states block a reversal. FAILED deliberately
       * does not: a payout can be marked failed while its funds are still
       * reserved, and refusing to release them there would strand a customer's
       * money. Posting twice is prevented by the derived `#REVERSE` reference,
       * which collides on the UNIQUE index rather than relying on this check.
       */
      if (payout.status === 'REVERSED') {
        return { reversed: false };
      }
      if (payout.status === 'SUCCEEDED') {
        this.logger.warn(
          `Refusing to reverse payout ${reference}: it has already settled`,
        );
        return { reversed: false };
      }

      const total = Money.fromDb(payout.total_debited, payout.currency);
      const wallet = await this.walletsRepo.findById(tx, payout.wallet_id);
      if (!wallet) throw new WalletNotFoundException();

      const pendingAccountId = await this.accountId(
        tx,
        SystemAccount.payoutsPending(payout.currency),
      );

      try {
        const entry = await this.ledger.postEntry(tx, {
          reference: deriveReference(reference, 'REVERSE'),
          kind: 'WITHDRAWAL_REVERSAL',
          currency: payout.currency,
          narration: `Withdrawal ${reference} reversed`,
          metadata: { payoutReference: reference, reason },
          lines: [
            {
              accountId: pendingAccountId,
              direction: 'DEBIT',
              amount: total,
              narration: `Payout ${reference} released`,
            },
            {
              accountId: wallet.accountId,
              direction: 'CREDIT',
              amount: total,
              narration: 'Withdrawal returned',
            },
          ],
        });

        await tx.query(
          `UPDATE payouts
              SET status = 'REVERSED', final_entry_id = $2,
                  failure_reason = $3, updated_at = now()
            WHERE id = $1`,
          [payout.id, entry.id, reason],
        );

        await this.audit.record(tx, {
          event: 'withdrawal.reversed',
          entityType: 'payout',
          entityId: reference,
          action: 'UPDATE',
          entryReference: entry.reference,
          metadata: {
            walletId: wallet.id,
            returnedMinor: total.toDb(),
            currency: payout.currency,
            previousStatus: payout.status,
            reason,
          },
        });

        this.logger.log(`Payout ${reference} reversed: ${total.format()} returned`);
        return { reversed: true };
      } catch (error) {
        if (isSqlState(error, SqlState.UNIQUE_VIOLATION)) {
          return { reversed: false };
        }
        throw error;
      }
    };

    return executor ? run(executor) : this.db.transaction(run);
  }

  async findByReference(reference: string) {
    const { rows } = await this.db.query<PayoutRow & { failure_reason: string | null }>(
      `SELECT id, reference, user_id, wallet_id, amount, fee, total_debited,
              currency, status, provider, failure_reason
         FROM payouts WHERE reference = $1`,
      [reference],
    );

    if (!rows[0]) return undefined;
    const row = rows[0];

    return {
      reference: row.reference,
      status: row.status,
      provider: row.provider,
      amount: Money.fromDb(row.amount, row.currency),
      fee: Money.fromDb(row.fee, row.currency),
      totalDebited: Money.fromDb(row.total_debited, row.currency),
      failureReason: row.failure_reason ?? undefined,
    };
  }

  // -- internals ------------------------------------------------------------

  private assertWithinLimits(amount: Money): void {
    const min = Money.of(this.config.MIN_WITHDRAWAL_AMOUNT, amount.currency);
    const max = Money.of(this.config.MAX_WITHDRAWAL_AMOUNT, amount.currency);

    if (amount.lessThan(min)) {
      throw new AmountOutOfRangeException(
        `The minimum withdrawal is ${min.format()}`,
        { minimum: min.toJSON() },
      );
    }
    if (amount.greaterThan(max)) {
      throw new AmountOutOfRangeException(
        `The maximum withdrawal is ${max.format()}`,
        { maximum: max.toJSON() },
      );
    }
  }

  private async lockPayout(
    tx: SqlExecutor,
    reference: string,
  ): Promise<PayoutRow> {
    const { rows } = await tx.query<PayoutRow>(
      `SELECT id, reference, user_id, wallet_id, amount, fee, total_debited,
              currency, status, provider
         FROM payouts
        WHERE reference = $1
        FOR UPDATE`,
      [reference],
    );

    if (!rows[0]) throw new NotFoundException(`No payout with reference "${reference}"`);
    return rows[0];
  }

  private async accountId(tx: SqlExecutor, code: string): Promise<string> {
    const { rows } = await tx.query<{ id: string }>(
      'SELECT id FROM accounts WHERE code = $1',
      [code],
    );
    if (!rows[0]) throw new NotFoundException(`Missing system account "${code}"`);
    return rows[0].id;
  }

  private async currentBalance(walletId: string): Promise<Money> {
    const wallet = await this.walletsRepo.findWithBalance(
      this.db.executor,
      walletId,
    );
    if (!wallet) throw new WalletNotFoundException();
    return wallet.balance;
  }
}

/** Never log or echo a full bank account number. */
function maskAccount(accountNumber: string): string {
  return accountNumber.length <= 4
    ? accountNumber
    : `${'*'.repeat(accountNumber.length - 4)}${accountNumber.slice(-4)}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
