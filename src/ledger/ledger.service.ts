import { Injectable, Logger } from '@nestjs/common';

import {
  DuplicateReferenceException,
  InsufficientFundsException,
  LedgerInvariantViolationException,
  NotFoundException,
} from '../common/exceptions';
import { Money, toInt } from '../common/money';
import {
  SqlState,
  asPostgresError,
  isSqlState,
  violatedConstraint,
  type SqlExecutor,
} from '../database/sql-executor';
import type {
  JournalEntryKind,
  LedgerDirection,
  PostEntryCommand,
  PostedEntry,
  PostedLine,
  PostingLine,
  TrialBalance,
} from './ledger.types';

interface EntryRow {
  id: string;
  reference: string;
  kind: JournalEntryKind;
  currency: string;
  narration: string;
  metadata: Record<string, unknown>;
  posted_at: Date;
}

interface LineRow {
  id: string;
  sequence: number;
  account_id: string;
  account_code: string;
  direction: LedgerDirection;
  amount: string;
  currency: string;
  balance_after: string;
  narration: string | null;
}

/**
 * The posting engine.
 *
 * Everything that moves money in this service goes through `postEntry`. There
 * is no other way to write to `ledger_lines`, which is what keeps the ledger
 * coherent: one function to review, one function to test, one place where the
 * ordering and error-mapping rules live.
 *
 * The method takes an explicit `SqlExecutor` rather than opening its own
 * transaction. Posting is almost never the whole unit of work — funding a
 * wallet also flips a payment intent to SUCCEEDED, a withdrawal also writes a
 * payout row — and those must commit together with the entry or not at all.
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  // No repository dependency: the posting path is deliberately raw SQL against
  // the executor it is handed, so nothing can slip a query onto a different
  // connection than the transaction being committed.
  constructor() {}

  /**
   * Writes one balanced journal entry.
   *
   * Application-level validation here duplicates the database triggers on
   * purpose: the triggers are the guarantee, but they produce a 500-shaped
   * failure at COMMIT. Catching a malformed entry before it reaches the
   * database yields a precise error and keeps the trigger for what it is
   * actually there for — the case nobody anticipated.
   */
  async postEntry(
    tx: SqlExecutor,
    command: PostEntryCommand,
  ): Promise<PostedEntry> {
    this.validate(command);

    const entryId = await this.insertEntry(tx, command);

    /**
     * Lines are inserted in a globally consistent order — by account id — while
     * keeping each line's original index as its `sequence`.
     *
     * The balance trigger takes a row lock on `account_balances` per line, so
     * two concurrent transfers touching the same pair of wallets in opposite
     * directions (A->B and B->A) would deadlock if each locked in its own
     * caller-supplied order. Sorting by a total order on the accounts removes
     * the cycle; display order is preserved separately.
     */
    const ordered = command.lines
      .map((line, index) => ({ line, sequence: index }))
      .sort((a, b) =>
        a.line.accountId === b.line.accountId
          ? a.sequence - b.sequence
          : a.line.accountId < b.line.accountId
            ? -1
            : 1,
      );

    for (const { line, sequence } of ordered) {
      await this.insertLine(tx, entryId, sequence, line, command);
    }

    return this.requireEntryById(tx, entryId);
  }

  /**
   * Posts the exact mirror of an existing entry.
   *
   * This is the only sanctioned way to undo something, because the ledger is
   * append-only — the original stays visible, and the correction sits beside it
   * with a pointer back. That is what makes the history auditable rather than
   * merely current.
   */
  async reverseEntry(
    tx: SqlExecutor,
    originalReference: string,
    reversalReference: string,
    narration?: string,
  ): Promise<PostedEntry> {
    const original = await this.findEntryByReference(tx, originalReference);
    if (!original) {
      throw new NotFoundException(
        `No ledger entry with reference "${originalReference}"`,
      );
    }

    return this.postEntry(tx, {
      reference: reversalReference,
      kind: 'REVERSAL',
      currency: original.currency,
      narration: narration ?? `Reversal of ${original.reference}`,
      reversesEntryId: original.id,
      metadata: { reverses: original.reference },
      lines: original.lines.map((line) => ({
        accountId: line.accountId,
        direction: line.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
        amount: line.amount,
        narration: line.narration,
      })),
    });
  }

  async findEntryByReference(
    tx: SqlExecutor,
    reference: string,
  ): Promise<PostedEntry | undefined> {
    const { rows } = await tx.query<EntryRow>(
      `SELECT id, reference, kind, currency, narration, metadata, posted_at
         FROM journal_entries
        WHERE reference = $1`,
      [reference],
    );

    if (!rows[0]) return undefined;
    return this.hydrate(tx, rows[0]);
  }

  async findEntryById(
    tx: SqlExecutor,
    id: string,
  ): Promise<PostedEntry | undefined> {
    const { rows } = await tx.query<EntryRow>(
      `SELECT id, reference, kind, currency, narration, metadata, posted_at
         FROM journal_entries
        WHERE id = $1`,
      [id],
    );

    if (!rows[0]) return undefined;
    return this.hydrate(tx, rows[0]);
  }

  /**
   * The trial balance: every account's debit and credit totals, and whether
   * they agree. In a correct double-entry system the two columns are equal by
   * construction, so a mismatch means corruption and is worth surfacing loudly
   * rather than discovering during a month-end reconciliation.
   */
  async trialBalance(tx: SqlExecutor, currency: string): Promise<TrialBalance> {
    const { rows } = await tx.query<{
      account_id: string;
      code: string;
      name: string;
      type: TrialBalance['rows'][number]['type'];
      currency: string;
      debit_balance: string;
      credit_balance: string;
    }>(
      `SELECT account_id, code, name, type, currency, debit_balance, credit_balance
         FROM ledger_trial_balance
        WHERE currency = $1
        ORDER BY type, code`,
      [currency],
    );

    let totalDebits = Money.zero(currency);
    let totalCredits = Money.zero(currency);

    const mapped = rows.map((row) => {
      const debitBalance = Money.fromDb(row.debit_balance, currency);
      const creditBalance = Money.fromDb(row.credit_balance, currency);
      totalDebits = totalDebits.plus(debitBalance);
      totalCredits = totalCredits.plus(creditBalance);

      return {
        accountId: row.account_id,
        code: row.code,
        name: row.name,
        type: row.type,
        currency: row.currency,
        debitBalance,
        creditBalance,
      };
    });

    return {
      currency,
      rows: mapped,
      totalDebits,
      totalCredits,
      balanced: totalDebits.equals(totalCredits),
      generatedAt: new Date(),
    };
  }

  /**
   * Recomputes every balance from the journal and reports any account whose
   * stored balance disagrees. An empty array is the system asserting it has not
   * drifted; anything else is a data-integrity incident.
   */
  async detectDrift(tx: SqlExecutor): Promise<
    Array<{ accountId: string; code: string; difference: string }>
  > {
    const { rows } = await tx.query<{
      account_id: string;
      code: string;
      difference: string;
    }>('SELECT account_id, code, difference FROM ledger_detect_drift()');

    return rows.map((row) => ({
      accountId: row.account_id,
      code: row.code,
      difference: row.difference,
    }));
  }

  // -- internals ------------------------------------------------------------

  private validate(command: PostEntryCommand): void {
    const { lines, currency, reference } = command;

    if (lines.length < 2) {
      throw new LedgerInvariantViolationException(
        `Entry "${reference}" has ${lines.length} line(s); double-entry requires at least two`,
      );
    }

    let debits = Money.zero(currency);
    let credits = Money.zero(currency);

    for (const line of lines) {
      if (!line.amount.isPositive()) {
        throw new LedgerInvariantViolationException(
          `Entry "${reference}" has a non-positive amount; direction carries the sign`,
          { accountId: line.accountId, amount: line.amount.toString() },
        );
      }
      if (line.amount.currency !== currency) {
        throw new LedgerInvariantViolationException(
          `Entry "${reference}" mixes ${currency} with ${line.amount.currency}`,
          { accountId: line.accountId },
        );
      }

      if (line.direction === 'DEBIT') debits = debits.plus(line.amount);
      else credits = credits.plus(line.amount);
    }

    if (!debits.equals(credits)) {
      throw new LedgerInvariantViolationException(
        `Entry "${reference}" does not balance: debits ${debits.format()} vs credits ${credits.format()}`,
        { debits: debits.toString(), credits: credits.toString() },
      );
    }
  }

  private async insertEntry(
    tx: SqlExecutor,
    command: PostEntryCommand,
  ): Promise<string> {
    try {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO journal_entries
           (reference, kind, currency, narration, metadata, reverses_entry_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         RETURNING id`,
        [
          command.reference,
          command.kind,
          command.currency,
          command.narration,
          JSON.stringify(command.metadata ?? {}),
          command.reversesEntryId ?? null,
        ],
      );
      return rows[0].id;
    } catch (error) {
      if (
        isSqlState(error, SqlState.UNIQUE_VIOLATION) &&
        violatedConstraint(error)?.includes('reference')
      ) {
        throw new DuplicateReferenceException(command.reference);
      }
      throw error;
    }
  }

  private async insertLine(
    tx: SqlExecutor,
    entryId: string,
    sequence: number,
    line: PostingLine,
    command: PostEntryCommand,
  ): Promise<void> {
    try {
      await tx.query(
        `INSERT INTO ledger_lines
           (entry_id, sequence, account_id, direction, amount, currency, balance_after, narration, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8::jsonb)`,
        [
          entryId,
          sequence,
          line.accountId,
          line.direction,
          line.amount.toDb(),
          line.amount.currency,
          line.narration ?? null,
          JSON.stringify(line.metadata ?? {}),
        ],
      );
    } catch (error) {
      throw this.translate(error, line, command);
    }
  }

  /**
   * Turns a trigger SQLSTATE into the right HTTP-shaped exception.
   *
   * Note the asymmetry, which is intentional: an overdraft is the caller's
   * problem (422), while an unbalanced entry or a mutation attempt is *ours*
   * (500) — the API surface cannot produce either, so seeing one means a bug
   * in this service rather than a bad request.
   */
  private translate(
    error: unknown,
    line: PostingLine,
    command: PostEntryCommand,
  ): unknown {
    const pgError = asPostgresError(error);
    if (!pgError) return error;

    switch (pgError.code) {
      case SqlState.INSUFFICIENT_FUNDS:
        return new InsufficientFundsException({
          accountId: line.accountId,
          attempted: line.amount.toJSON(),
          reference: command.reference,
        });

      case SqlState.CURRENCY_MISMATCH:
        return new LedgerInvariantViolationException(
          pgError.message ?? 'Currency mismatch between line and account',
          { accountId: line.accountId, reference: command.reference },
        );

      case SqlState.ACCOUNT_NOT_ACTIVE:
        return new LedgerInvariantViolationException(
          pgError.message ?? 'Target ledger account is not active',
          { accountId: line.accountId, reference: command.reference },
        );

      case SqlState.UNBALANCED_ENTRY:
      case SqlState.APPEND_ONLY_VIOLATION:
        this.logger.error(
          `Ledger invariant breached posting "${command.reference}": ${pgError.message}`,
        );
        return new LedgerInvariantViolationException(
          'The ledger rejected this posting',
          { reference: command.reference },
        );

      case SqlState.FOREIGN_KEY_VIOLATION:
        return new NotFoundException(
          `Ledger account ${line.accountId} does not exist`,
        );

      default:
        return error;
    }
  }

  private async requireEntryById(
    tx: SqlExecutor,
    id: string,
  ): Promise<PostedEntry> {
    const entry = await this.findEntryById(tx, id);
    if (!entry) {
      throw new LedgerInvariantViolationException(
        `Entry ${id} vanished immediately after being written`,
      );
    }
    return entry;
  }

  private async hydrate(tx: SqlExecutor, row: EntryRow): Promise<PostedEntry> {
    const { rows: lineRows } = await tx.query<LineRow>(
      `SELECT l.id, l.sequence, l.account_id, a.code AS account_code,
              l.direction, l.amount, l.currency, l.balance_after, l.narration
         FROM ledger_lines l
         JOIN accounts a ON a.id = l.account_id
        WHERE l.entry_id = $1
        ORDER BY l.sequence`,
      [row.id],
    );

    const lines: PostedLine[] = lineRows.map((line) => ({
      id: line.id,
      sequence: toInt(line.sequence),
      accountId: line.account_id,
      accountCode: line.account_code,
      direction: line.direction,
      amount: Money.fromDb(line.amount, line.currency),
      balanceAfter: Money.fromDb(line.balance_after, line.currency),
      narration: line.narration ?? undefined,
    }));

    return {
      id: row.id,
      reference: row.reference,
      kind: row.kind,
      currency: row.currency,
      narration: row.narration,
      metadata: row.metadata ?? {},
      postedAt: new Date(row.posted_at),
      lines,
    };
  }
}
