import { Inject, Injectable } from '@nestjs/common';

import { APP_CONFIG, type AppConfig } from '../config/app-config';
import {
  WalletFrozenException,
  WalletNotFoundException,
} from '../common/exceptions';
import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import { AccountsRepository } from '../ledger/accounts.repository';
import { SystemAccount } from '../ledger/ledger.types';
import {
  WalletsRepository,
  type WalletRecord,
  type WalletTransaction,
  type WalletWithBalance,
} from './wallets.repository';

@Injectable()
export class WalletsService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly wallets: WalletsRepository,
    private readonly accounts: AccountsRepository,
  ) {}

  /**
   * Creates a wallet and the LIABILITY account that backs it.
   *
   * The account is a liability because the balance is money the platform owes
   * the user — it is not the platform's asset. Getting this the wrong way round
   * is the classic way a wallet ledger ends up reporting a healthy balance
   * sheet while being insolvent.
   *
   * `allowsNegativeBalance` stays false, which is what makes the overdraft check
   * in `ledger_apply_line_to_balance` apply to this account.
   */
  async provision(
    tx: SqlExecutor,
    userId: string,
    currency = this.config.DEFAULT_CURRENCY,
  ): Promise<WalletRecord> {
    const existing = await this.wallets.findByUser(tx, userId, currency);
    if (existing) return existing;

    // The wallet id is minted first so the account code can embed it, keeping
    // the account <-> wallet mapping legible in the chart of accounts.
    const { rows } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
    const walletId = rows[0].id;

    const account = await this.accounts.create(tx, {
      code: SystemAccount.wallet(walletId),
      name: `User wallet ${walletId}`,
      type: 'LIABILITY',
      currency,
      isSystem: false,
      allowsNegativeBalance: false,
      metadata: { userId, walletId },
    });

    const { rows: created } = await tx.query<{ id: string }>(
      `INSERT INTO wallets (id, user_id, account_id, currency)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [walletId, userId, account.id, currency],
    );

    const wallet = await this.wallets.findById(tx, created[0].id);
    if (!wallet) throw new WalletNotFoundException('Wallet creation failed');
    return wallet;
  }

  async getForUser(
    userId: string,
    currency = this.config.DEFAULT_CURRENCY,
  ): Promise<WalletWithBalance> {
    const wallet = await this.wallets.findByUserWithBalance(
      this.db.executor,
      userId,
      currency,
    );

    if (!wallet) {
      throw new WalletNotFoundException(
        `No ${currency} wallet for this account`,
      );
    }
    return wallet;
  }

  async getById(walletId: string): Promise<WalletWithBalance> {
    const wallet = await this.wallets.findWithBalance(this.db.executor, walletId);
    if (!wallet) throw new WalletNotFoundException();
    return wallet;
  }

  /**
   * Loads a wallet for a money-moving operation, refusing frozen ones.
   *
   * Called inside the caller's transaction so the status check and the posting
   * that follows see the same snapshot.
   */
  async requireSpendable(
    tx: SqlExecutor,
    walletId: string,
  ): Promise<WalletRecord> {
    const wallet = await this.wallets.findById(tx, walletId);
    if (!wallet) throw new WalletNotFoundException();
    if (wallet.status !== 'ACTIVE') throw new WalletFrozenException(wallet.id);
    return wallet;
  }

  async listTransactions(
    walletId: string,
    options: { limit: number; cursor?: { createdAt: Date; id: string } },
  ): Promise<WalletTransaction[]> {
    return this.wallets.listTransactions(this.db.executor, walletId, options);
  }
}
