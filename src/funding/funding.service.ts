import { Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import {
  AmountOutOfRangeException,
  NotFoundException,
  WalletNotFoundException,
} from '../common/exceptions';
import { Money } from '../common/money';
import { ReferencePrefix, generateReference } from '../common/reference';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import { LedgerService } from '../ledger/ledger.service';
import { SystemAccount } from '../ledger/ledger.types';
import { PaymentProviderRegistry } from '../payments/payment-provider.registry';
import type { ProviderName } from '../payments/payment-provider.interface';
import { WalletsRepository } from '../wallets/wallets.repository';
import type { FundWalletDto } from './funding.dto';

export interface FundingInitResult {
  reference: string;
  provider: ProviderName;
  amount: Money;
  authorizationUrl: string;
  status: 'PENDING';
}

interface IntentRow {
  id: string;
  reference: string;
  user_id: string;
  wallet_id: string;
  amount: string;
  currency: string;
  provider: ProviderName;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'ABANDONED';
  entry_id: string | null;
}

@Injectable()
export class FundingService {
  private readonly logger = new Logger(FundingService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletsRepository,
    private readonly providers: PaymentProviderRegistry,
    private readonly audit: AuditService,
  ) {}

  /**
   * Starts a funding attempt and returns a checkout URL.
   *
   * Nothing is credited here. The wallet moves only when the provider tells us
   * the money actually arrived, over a signed webhook — trusting the redirect
   * back from a checkout page would let anyone credit themselves by replaying a
   * URL.
   *
   * The intent row is committed *before* the provider is called so that a
   * webhook racing ahead of our own response still finds something to match on.
   */
  async initiate(
    userId: string,
    email: string,
    dto: FundWalletDto,
  ): Promise<FundingInitResult> {
    const currency = (dto.currency ?? this.config.DEFAULT_CURRENCY).toUpperCase();
    const amount = Money.of(dto.amount, currency);

    if (!amount.isPositive()) {
      throw new AmountOutOfRangeException('Funding amount must be positive');
    }

    const providerName = dto.provider ?? this.providers.defaultName;
    const provider = this.providers.get(providerName);
    const reference = generateReference(ReferencePrefix.funding);

    const wallet = await this.wallets.findByUser(
      this.db.executor,
      userId,
      currency,
    );
    if (!wallet) {
      throw new WalletNotFoundException(`No ${currency} wallet for this account`);
    }

    await this.db.query(
      `INSERT INTO payment_intents
         (reference, user_id, wallet_id, amount, currency, provider, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        reference,
        userId,
        wallet.id,
        amount.toDb(),
        currency,
        providerName,
        JSON.stringify(dto.metadata ?? {}),
      ],
    );

    try {
      const checkout = await provider.initializeCharge({
        reference,
        amount,
        email,
        metadata: { userId, walletId: wallet.id, ...(dto.metadata ?? {}) },
      });

      await this.db.query(
        `UPDATE payment_intents
            SET provider_reference = $2, authorization_url = $3, updated_at = now()
          WHERE reference = $1`,
        [reference, checkout.providerReference, checkout.authorizationUrl],
      );

      // Detached: no money has moved, and the intent row is already committed,
      // so there is no transaction for this to ride along with.
      await this.audit.recordDetached({
        event: 'funding.initiated',
        entityType: 'payment_intent',
        entityId: reference,
        action: 'CREATE',
        actorId: userId,
        metadata: {
          walletId: wallet.id,
          amountMinor: amount.toDb(),
          currency,
          provider: providerName,
        },
      });

      return {
        reference,
        provider: providerName,
        amount,
        authorizationUrl: checkout.authorizationUrl,
        status: 'PENDING',
      };
    } catch (error) {
      await this.db.query(
        `UPDATE payment_intents
            SET status = 'FAILED', failure_reason = $2, updated_at = now()
          WHERE reference = $1`,
        [reference, describe(error)],
      );
      throw error;
    }
  }

  /**
   * Credits a wallet for a successful charge. Called only from the webhook
   * handler, inside its transaction.
   *
   *   DR  PSP settlement asset   amount   (we now hold this at the provider)
   *   CR  user wallet liability  amount   (we now owe it to the user)
   *
   * Safe to call repeatedly: the intent is re-read `FOR UPDATE` and an
   * already-SUCCEEDED intent returns without posting. The derived ledger
   * reference is a second guard — a duplicate would collide with the UNIQUE
   * index even if the status check were somehow bypassed.
   */
  async creditFromCharge(
    tx: SqlExecutor,
    params: {
      reference: string;
      provider: ProviderName;
      providerReference?: string;
      amount?: Money;
    },
  ): Promise<{ credited: boolean; entryReference?: string }> {
    const { rows } = await tx.query<IntentRow>(
      `SELECT id, reference, user_id, wallet_id, amount, currency, provider, status, entry_id
         FROM payment_intents
        WHERE reference = $1
        FOR UPDATE`,
      [params.reference],
    );

    const intent = rows[0];
    if (!intent) {
      throw new NotFoundException(
        `No funding intent for reference "${params.reference}"`,
      );
    }

    if (intent.status === 'SUCCEEDED') {
      this.logger.log(`Funding ${intent.reference} already credited; ignoring replay`);
      return { credited: false };
    }

    const expected = Money.fromDb(intent.amount, intent.currency);

    /**
     * Credit what the provider says actually settled, not what we asked for.
     * Partial and over-payments are both real, and the ledger must reflect the
     * money that exists rather than the money that was intended. A discrepancy
     * is recorded on the entry so reconciliation can find it.
     */
    const settled = params.amount ?? expected;
    const mismatch = !settled.equals(expected);

    if (mismatch) {
      this.logger.warn(
        `Funding ${intent.reference}: provider settled ${settled.format()} against an intent of ${expected.format()}`,
      );
    }

    const wallet = await this.wallets.findById(tx, intent.wallet_id);
    if (!wallet) throw new WalletNotFoundException();

    const settlementCode =
      intent.provider === 'paystack'
        ? SystemAccount.paystackSettlement(intent.currency)
        : SystemAccount.flutterwaveSettlement(intent.currency);

    const { rows: accountRows } = await tx.query<{ id: string }>(
      'SELECT id FROM accounts WHERE code = $1',
      [settlementCode],
    );
    if (!accountRows[0]) {
      throw new NotFoundException(`Missing settlement account "${settlementCode}"`);
    }

    const entry = await this.ledger.postEntry(tx, {
      reference: intent.reference,
      kind: 'WALLET_FUNDING',
      currency: intent.currency,
      narration: `Wallet funding via ${intent.provider}`,
      metadata: {
        walletId: wallet.id,
        userId: intent.user_id,
        provider: intent.provider,
        providerReference: params.providerReference,
        intendedAmountMinor: expected.toDb(),
        amountMismatch: mismatch,
      },
      lines: [
        {
          accountId: accountRows[0].id,
          direction: 'DEBIT',
          amount: settled,
          narration: `Settlement received from ${intent.provider}`,
        },
        {
          accountId: wallet.accountId,
          direction: 'CREDIT',
          amount: settled,
          narration: 'Wallet funded',
        },
      ],
    });

    await tx.query(
      `UPDATE payment_intents
          SET status = 'SUCCEEDED',
              entry_id = $2,
              provider_reference = COALESCE(provider_reference, $3),
              updated_at = now()
        WHERE id = $1`,
      [intent.id, entry.id, params.providerReference ?? null],
    );

    await this.audit.record(tx, {
      event: 'funding.credited',
      actorType: 'PROVIDER',
      entityType: 'payment_intent',
      entityId: intent.reference,
      action: 'EXECUTE',
      entryReference: entry.reference,
      metadata: {
        walletId: wallet.id,
        userId: intent.user_id,
        settledMinor: settled.toDb(),
        intendedMinor: expected.toDb(),
        amountMismatch: mismatch,
        currency: intent.currency,
        provider: intent.provider,
        providerReference: params.providerReference,
        previousStatus: intent.status,
      },
    });

    this.logger.log(`Funded wallet ${wallet.id} with ${settled.format()} (${intent.reference})`);

    return { credited: true, entryReference: entry.reference };
  }

  /** Records a failed charge. No ledger entry: no money moved. */
  async markFailed(
    tx: SqlExecutor,
    reference: string,
    reason?: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE payment_intents
          SET status = 'FAILED', failure_reason = $2, updated_at = now()
        WHERE reference = $1 AND status = 'PENDING'`,
      [reference, reason ?? 'Charge failed at provider'],
    );
  }

  async findByReference(reference: string) {
    const { rows } = await this.db.query<IntentRow & { authorization_url: string }>(
      `SELECT id, reference, user_id, wallet_id, amount, currency, provider,
              status, entry_id, authorization_url
         FROM payment_intents
        WHERE reference = $1`,
      [reference],
    );

    if (!rows[0]) return undefined;

    return {
      reference: rows[0].reference,
      status: rows[0].status,
      provider: rows[0].provider,
      amount: Money.fromDb(rows[0].amount, rows[0].currency),
      walletId: rows[0].wallet_id,
      authorizationUrl: rows[0].authorization_url,
    };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
