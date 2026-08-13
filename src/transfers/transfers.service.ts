import { Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import {
  AmountOutOfRangeException,
  CurrencyMismatchException,
  SelfTransferException,
  WalletNotFoundException,
} from '../common/exceptions';
import { Money } from '../common/money';
import { ReferencePrefix, generateReference } from '../common/reference';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import { LedgerService } from '../ledger/ledger.service';
import { SystemAccount, type PostingLine } from '../ledger/ledger.types';
import { WalletsRepository } from '../wallets/wallets.repository';
import { WalletsService } from '../wallets/wallets.service';
import type { TransferDto } from './transfers.dto';

export interface TransferResult {
  reference: string;
  status: 'COMPLETED';
  amount: Money;
  fee: Money;
  totalDebited: Money;
  from: { walletId: string; balanceAfter: Money };
  to: { walletId: string };
  narration: string;
  postedAt: Date;
}

@Injectable()
export class TransfersService {
  private readonly logger = new Logger(TransfersService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletsService,
    private readonly walletsRepo: WalletsRepository,
    private readonly audit: AuditService,
  ) {}

  /**
   * Wallet-to-wallet transfer.
   *
   * Internal movement only: no provider is involved, so the whole operation is
   * a single ledger entry and either fully happens or fully does not. There is
   * no intermediate state where the sender has been debited but the recipient
   * has not been credited, because both legs are the same INSERT set inside one
   * transaction.
   *
   *   DR  sender wallet        amount + fee
   *   CR  recipient wallet     amount
   *   CR  platform fee revenue fee
   *
   * The overdraft check lives in the database trigger, not here: a balance read
   * followed by an application-side comparison is a TOCTOU race, and under
   * concurrent spends it is exactly how a wallet goes negative.
   */
  async transfer(userId: string, dto: TransferDto): Promise<TransferResult> {
    const reference = dto.reference ?? generateReference(ReferencePrefix.transfer);

    const currency = dto.currency ?? this.config.DEFAULT_CURRENCY;

    return this.db.transaction(async (tx) => {
      // Every read below uses `tx`, never the pool. Mixing the two would read a
      // pre-transaction snapshot of the very balances being moved.
      const sender = await this.walletsRepo.findByUser(tx, userId, currency);
      if (!sender) {
        throw new WalletNotFoundException(`No ${currency} wallet for this account`);
      }

      const senderWallet = await this.wallets.requireSpendable(tx, sender.id);
      const recipientWallet = await this.resolveRecipient(tx, dto, currency);

      if (recipientWallet.id === senderWallet.id) {
        throw new SelfTransferException();
      }
      if (recipientWallet.status !== 'ACTIVE') {
        throw new WalletNotFoundException(
          'The recipient wallet cannot receive funds right now',
        );
      }
      if (recipientWallet.currency !== senderWallet.currency) {
        throw new CurrencyMismatchException(
          `Cannot transfer ${senderWallet.currency} into a ${recipientWallet.currency} wallet`,
          {
            from: senderWallet.currency,
            to: recipientWallet.currency,
          },
        );
      }

      const amount = Money.of(dto.amount, senderWallet.currency);
      if (!amount.isPositive()) {
        throw new AmountOutOfRangeException('Transfer amount must be positive');
      }

      const fee = this.calculateFee(amount);
      const totalDebited = amount.plus(fee);

      const senderAccount = senderWallet.accountId;
      const recipientAccount = recipientWallet.accountId;
      const feeAccount = fee.isPositive()
        ? await this.resolveFeeAccountId(tx, senderWallet.currency)
        : undefined;

      const lines: PostingLine[] = [
        {
          accountId: senderAccount,
          direction: 'DEBIT',
          amount: totalDebited,
          narration: `Transfer to wallet ${recipientWallet.id}`,
        },
        {
          accountId: recipientAccount,
          direction: 'CREDIT',
          amount,
          narration: `Transfer from wallet ${senderWallet.id}`,
        },
      ];

      // Only post a fee leg when there is a fee — a zero-amount line is
      // rejected by the ledger, and rightly so.
      if (fee.isPositive() && feeAccount) {
        lines.push({
          accountId: feeAccount,
          direction: 'CREDIT',
          amount: fee,
          narration: `Transfer fee on ${reference}`,
        });
      }

      const entry = await this.ledger.postEntry(tx, {
        reference,
        kind: 'WALLET_TRANSFER',
        currency: senderWallet.currency,
        narration: dto.narration ?? 'Wallet transfer',
        metadata: {
          fromWalletId: senderWallet.id,
          toWalletId: recipientWallet.id,
          initiatedBy: userId,
          feeMinor: fee.toDb(),
        },
        lines,
      });

      /**
       * On the transaction, so the audit row and the money it describes commit
       * together. A transfer that happened without a corresponding audit entry
       * would be indistinguishable from one nobody authorised.
       */
      await this.audit.record(tx, {
        event: 'transfer.completed',
        entityType: 'wallet',
        entityId: senderWallet.id,
        action: 'EXECUTE',
        entryReference: entry.reference,
        metadata: {
          toWalletId: recipientWallet.id,
          amountMinor: amount.toDb(),
          feeMinor: fee.toDb(),
          totalDebitedMinor: totalDebited.toDb(),
          currency: senderWallet.currency,
        },
      });

      const senderLine = entry.lines.find(
        (line) => line.accountId === senderAccount,
      );

      this.logger.log(
        `Transfer ${reference}: ${totalDebited.format()} from ${senderWallet.id} to ${recipientWallet.id}`,
      );

      return {
        reference: entry.reference,
        status: 'COMPLETED' as const,
        amount,
        fee,
        totalDebited,
        from: {
          walletId: senderWallet.id,
          balanceAfter: senderLine?.balanceAfter ?? Money.zero(senderWallet.currency),
        },
        to: { walletId: recipientWallet.id },
        narration: entry.narration,
        postedAt: entry.postedAt,
      };
    });
  }

  /**
   * Percentage component plus a flat component, both configurable. Rounding is
   * half-up inside `Money`, and the result is always a whole number of minor
   * units — the ledger cannot hold a fraction of a kobo.
   */
  private calculateFee(amount: Money): Money {
    const percentage = amount.percentageBps(this.config.TRANSFER_FEE_BPS);
    const flat = Money.of(this.config.TRANSFER_FEE_FLAT, amount.currency);
    return percentage.plus(flat);
  }

  private async resolveRecipient(
    tx: SqlExecutor,
    dto: TransferDto,
    currency: string,
  ) {
    if (dto.recipientWalletId) {
      const wallet = await this.walletsRepo.findById(tx, dto.recipientWalletId);
      if (!wallet) throw new WalletNotFoundException('Recipient wallet not found');
      return wallet;
    }

    const { rows } = await tx.query<{ id: string }>(
      `SELECT w.id
         FROM wallets w
         JOIN users u ON u.id = w.user_id
        WHERE lower(u.email) = lower($1) AND w.currency = $2`,
      [dto.recipientEmail, currency],
    );

    if (!rows[0]) {
      throw new WalletNotFoundException(
        'No wallet found for that recipient email',
      );
    }

    const wallet = await this.walletsRepo.findById(tx, rows[0].id);
    if (!wallet) throw new WalletNotFoundException('Recipient wallet not found');
    return wallet;
  }

  private async resolveFeeAccountId(
    tx: SqlExecutor,
    currency: string,
  ): Promise<string> {
    const { rows } = await tx.query<{ id: string }>(
      'SELECT id FROM accounts WHERE code = $1',
      [SystemAccount.feeRevenue(currency)],
    );

    if (!rows[0]) {
      throw new CurrencyMismatchException(
        `No fee revenue account exists for ${currency}; add it in a migration before enabling this currency`,
      );
    }
    return rows[0].id;
  }
}
