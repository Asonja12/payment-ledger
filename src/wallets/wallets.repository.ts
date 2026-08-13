import { Injectable } from '@nestjs/common';

import { Money, toInt } from '../common/money';
import type { SqlExecutor } from '../database/sql-executor';

export interface WalletRecord {
  id: string;
  userId: string;
  accountId: string;
  currency: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  createdAt: Date;
}

export interface WalletWithBalance extends WalletRecord {
  balance: Money;
  version: number;
  balanceUpdatedAt: Date;
}

export interface WalletTransaction {
  id: string;
  entryId: string;
  reference: string;
  kind: string;
  /** Relative to this wallet: CREDIT is money in, DEBIT is money out. */
  direction: 'DEBIT' | 'CREDIT';
  amount: Money;
  balanceAfter: Money;
  narration: string;
  metadata: Record<string, unknown>;
  postedAt: Date;
  /** The line's own timestamp — this, with `id`, is the pagination cursor. */
  createdAt: Date;
}

interface WalletRow {
  id: string;
  user_id: string;
  account_id: string;
  currency: string;
  status: WalletRecord['status'];
  created_at: Date;
}

interface WalletBalanceRow extends WalletRow {
  balance: string;
  version: string;
  balance_updated_at: Date;
}

const WALLET_COLUMNS = 'id, user_id, account_id, currency, status, created_at';

@Injectable()
export class WalletsRepository {
  async create(
    tx: SqlExecutor,
    input: { userId: string; accountId: string; currency: string },
  ): Promise<WalletRecord> {
    const { rows } = await tx.query<WalletRow>(
      `INSERT INTO wallets (user_id, account_id, currency)
       VALUES ($1, $2, $3)
       RETURNING ${WALLET_COLUMNS}`,
      [input.userId, input.accountId, input.currency],
    );
    return mapWallet(rows[0]);
  }

  async findById(
    tx: SqlExecutor,
    id: string,
  ): Promise<WalletRecord | undefined> {
    const { rows } = await tx.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM wallets WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapWallet(rows[0]) : undefined;
  }

  async findByUser(
    tx: SqlExecutor,
    userId: string,
    currency: string,
  ): Promise<WalletRecord | undefined> {
    const { rows } = await tx.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM wallets WHERE user_id = $1 AND currency = $2`,
      [userId, currency],
    );
    return rows[0] ? mapWallet(rows[0]) : undefined;
  }

  async findWithBalance(
    tx: SqlExecutor,
    walletId: string,
  ): Promise<WalletWithBalance | undefined> {
    const { rows } = await tx.query<WalletBalanceRow>(
      `SELECT w.id, w.user_id, w.account_id, w.currency, w.status, w.created_at,
              b.balance, b.version, b.updated_at AS balance_updated_at
         FROM wallets w
         JOIN account_balances b ON b.account_id = w.account_id
        WHERE w.id = $1`,
      [walletId],
    );

    return rows[0] ? mapWalletWithBalance(rows[0]) : undefined;
  }

  async findByUserWithBalance(
    tx: SqlExecutor,
    userId: string,
    currency: string,
  ): Promise<WalletWithBalance | undefined> {
    const { rows } = await tx.query<WalletBalanceRow>(
      `SELECT w.id, w.user_id, w.account_id, w.currency, w.status, w.created_at,
              b.balance, b.version, b.updated_at AS balance_updated_at
         FROM wallets w
         JOIN account_balances b ON b.account_id = w.account_id
        WHERE w.user_id = $1 AND w.currency = $2`,
      [userId, currency],
    );

    return rows[0] ? mapWalletWithBalance(rows[0]) : undefined;
  }

  /**
   * Statement lines for a wallet, newest first.
   *
   * Keyset pagination on (created_at, id) rather than OFFSET: a ledger grows
   * without bound and only ever appends, so a cursor stays correct and cheap
   * where an offset scan degrades and can skip rows as new ones land.
   */
  async listTransactions(
    tx: SqlExecutor,
    walletId: string,
    options: { limit: number; cursor?: { createdAt: Date; id: string } },
  ): Promise<WalletTransaction[]> {
    const params: unknown[] = [walletId, options.limit];
    let keyset = '';

    if (options.cursor) {
      keyset = 'AND (l.created_at, l.id) < ($3::timestamptz, $4::uuid)';
      params.push(options.cursor.createdAt.toISOString(), options.cursor.id);
    }

    const { rows } = await tx.query<{
      id: string;
      entry_id: string;
      reference: string;
      kind: string;
      direction: 'DEBIT' | 'CREDIT';
      amount: string;
      currency: string;
      balance_after: string;
      narration: string;
      line_narration: string | null;
      metadata: Record<string, unknown>;
      posted_at: Date;
      created_at: Date;
    }>(
      `SELECT l.id, l.entry_id, e.reference, e.kind, l.direction, l.amount,
              l.currency, l.balance_after, e.narration, l.narration AS line_narration,
              e.metadata, e.posted_at, l.created_at
         FROM ledger_lines l
         JOIN wallets w          ON w.account_id = l.account_id
         JOIN journal_entries e  ON e.id = l.entry_id
        WHERE w.id = $1 ${keyset}
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT $2`,
      params,
    );

    return rows.map((row) => ({
      id: row.id,
      entryId: row.entry_id,
      reference: row.reference,
      kind: row.kind,
      direction: row.direction,
      amount: Money.fromDb(row.amount, row.currency),
      balanceAfter: Money.fromDb(row.balance_after, row.currency),
      narration: row.line_narration ?? row.narration,
      metadata: row.metadata ?? {},
      postedAt: new Date(row.posted_at),
      createdAt: new Date(row.created_at),
    }));
  }
}

function mapWallet(row: WalletRow): WalletRecord {
  return {
    id: row.id,
    userId: row.user_id,
    accountId: row.account_id,
    currency: row.currency,
    status: row.status,
    createdAt: new Date(row.created_at),
  };
}

function mapWalletWithBalance(row: WalletBalanceRow): WalletWithBalance {
  return {
    ...mapWallet(row),
    balance: Money.fromDb(row.balance, row.currency),
    version: toInt(row.version),
    balanceUpdatedAt: new Date(row.balance_updated_at),
  };
}
