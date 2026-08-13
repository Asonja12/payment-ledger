import { Injectable } from '@nestjs/common';

import { Money, toInt } from '../common/money';
import type { SqlExecutor } from '../database/sql-executor';
import type {
  AccountBalance,
  AccountType,
  LedgerAccount,
} from './ledger.types';

interface AccountRow {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  status: LedgerAccount['status'];
  normal_balance: LedgerAccount['normalBalance'];
  allows_negative_balance: boolean;
  is_system: boolean;
}

interface BalanceRow extends AccountRow {
  balance: string;
  total_debits: string;
  total_credits: string;
  version: string;
  updated_at: Date;
}

const ACCOUNT_COLUMNS = `
  id, code, name, type, currency, status,
  normal_balance, allows_negative_balance, is_system
`;

@Injectable()
export class AccountsRepository {
  async findById(
    tx: SqlExecutor,
    id: string,
  ): Promise<LedgerAccount | undefined> {
    const { rows } = await tx.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapAccount(rows[0]) : undefined;
  }

  async findByCode(
    tx: SqlExecutor,
    code: string,
  ): Promise<LedgerAccount | undefined> {
    const { rows } = await tx.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE code = $1`,
      [code],
    );
    return rows[0] ? mapAccount(rows[0]) : undefined;
  }

  /** Resolves several codes in one round trip, keyed by code. */
  async findByCodes(
    tx: SqlExecutor,
    codes: readonly string[],
  ): Promise<Map<string, LedgerAccount>> {
    if (codes.length === 0) return new Map();

    const { rows } = await tx.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE code = ANY($1::text[])`,
      [[...codes]],
    );

    return new Map(rows.map((row) => [row.code, mapAccount(row)]));
  }

  async create(
    tx: SqlExecutor,
    input: {
      code: string;
      name: string;
      type: AccountType;
      currency: string;
      isSystem?: boolean;
      allowsNegativeBalance?: boolean;
      metadata?: Record<string, unknown>;
    },
  ): Promise<LedgerAccount> {
    const { rows } = await tx.query<AccountRow>(
      `INSERT INTO accounts (code, name, type, currency, is_system, allows_negative_balance, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING ${ACCOUNT_COLUMNS}`,
      [
        input.code,
        input.name,
        input.type,
        input.currency,
        input.isSystem ?? false,
        input.allowsNegativeBalance ?? false,
        JSON.stringify(input.metadata ?? {}),
      ],
    );

    return mapAccount(rows[0]);
  }

  async getBalance(
    tx: SqlExecutor,
    accountId: string,
  ): Promise<AccountBalance | undefined> {
    const { rows } = await tx.query<BalanceRow>(
      `SELECT a.id, a.code, a.name, a.type, a.currency, a.status,
              a.normal_balance, a.allows_negative_balance, a.is_system,
              b.balance, b.total_debits, b.total_credits, b.version, b.updated_at
         FROM accounts a
         JOIN account_balances b ON b.account_id = a.id
        WHERE a.id = $1`,
      [accountId],
    );

    return rows[0] ? mapBalance(rows[0]) : undefined;
  }

  async getBalanceByCode(
    tx: SqlExecutor,
    code: string,
  ): Promise<AccountBalance | undefined> {
    const { rows } = await tx.query<BalanceRow>(
      `SELECT a.id, a.code, a.name, a.type, a.currency, a.status,
              a.normal_balance, a.allows_negative_balance, a.is_system,
              b.balance, b.total_debits, b.total_credits, b.version, b.updated_at
         FROM accounts a
         JOIN account_balances b ON b.account_id = a.id
        WHERE a.code = $1`,
      [code],
    );

    return rows[0] ? mapBalance(rows[0]) : undefined;
  }
}

function mapAccount(row: AccountRow): LedgerAccount {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    currency: row.currency,
    status: row.status,
    normalBalance: row.normal_balance,
    allowsNegativeBalance: row.allows_negative_balance,
    isSystem: row.is_system,
  };
}

function mapBalance(row: BalanceRow): AccountBalance {
  return {
    accountId: row.id,
    code: row.code,
    balance: Money.fromDb(row.balance, row.currency),
    totalDebits: Money.fromDb(row.total_debits, row.currency),
    totalCredits: Money.fromDb(row.total_credits, row.currency),
    version: toInt(row.version),
    updatedAt: new Date(row.updated_at),
  };
}
