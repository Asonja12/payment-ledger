/**
 * The narrow database surface the rest of the application is allowed to see.
 *
 * Repositories depend on `SqlExecutor`, never on a concrete driver. That is
 * what lets the same SQL run against node-postgres in production and against
 * PGlite (Postgres compiled to WebAssembly) in the test suite — the tests
 * exercise real Postgres semantics: deferred constraint triggers, row locks,
 * SQLSTATEs and all.
 */

export interface SqlResult<TRow> {
  rows: TRow[];
  rowCount: number;
}

/** Anything that can run a parameterised statement. A pool, or a transaction. */
export interface SqlExecutor {
  query<TRow = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<SqlResult<TRow>>;
}

export type IsolationLevel =
  | 'READ COMMITTED'
  | 'REPEATABLE READ'
  | 'SERIALIZABLE';

export interface TransactionOptions {
  isolationLevel?: IsolationLevel;
  readOnly?: boolean;
  /**
   * How many times to retry the whole transaction when Postgres aborts it with
   * a serialization failure (40001) or a deadlock (40P01). Both are transient
   * by definition — the correct response is to run the closure again, which is
   * why the closure must have no side effects outside the transaction.
   */
  retries?: number;
}

export interface DatabaseDriver extends SqlExecutor {
  readonly name: string;
  init(): Promise<void>;
  close(): Promise<void>;
  transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  /**
   * Runs a multi-statement SQL script atomically. Parameter binding uses the
   * extended query protocol, which is one-statement-at-a-time, so migrations
   * need this separate path.
   */
  runScript(script: string): Promise<void>;
}

/** Postgres SQLSTATEs this codebase reacts to by name rather than by message. */
export const SqlState = {
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  CHECK_VIOLATION: '23514',
  SERIALIZATION_FAILURE: '40001',
  DEADLOCK_DETECTED: '40P01',

  /** Application classes raised by the ledger triggers — see 0002_ledger_invariants.sql */
  INSUFFICIENT_FUNDS: 'LGR01',
  UNBALANCED_ENTRY: 'LGR02',
  APPEND_ONLY_VIOLATION: 'LGR03',
  CURRENCY_MISMATCH: 'LGR04',
  ACCOUNT_NOT_ACTIVE: 'LGR05',
  /** Raised by the lifecycle triggers in 0004 — see assert_legal_transition. */
  ILLEGAL_TRANSITION: 'LGR06',
} as const;

export type SqlStateCode = (typeof SqlState)[keyof typeof SqlState];

interface PostgresErrorShape {
  code?: string;
  message?: string;
  constraint?: string;
  detail?: string;
}

/** Narrows an unknown thrown value to something carrying a Postgres SQLSTATE. */
export function asPostgresError(error: unknown): PostgresErrorShape | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as PostgresErrorShape;
  return typeof candidate.code === 'string' ? candidate : undefined;
}

export function isSqlState(error: unknown, ...codes: string[]): boolean {
  const pgError = asPostgresError(error);
  return pgError !== undefined && codes.includes(pgError.code as string);
}

/** True for errors Postgres expects the client to simply try again. */
export function isRetryableSqlError(error: unknown): boolean {
  return isSqlState(
    error,
    SqlState.SERIALIZATION_FAILURE,
    SqlState.DEADLOCK_DETECTED,
  );
}

/** The unique index or constraint that a 23505 tripped over, if identifiable. */
export function violatedConstraint(error: unknown): string | undefined {
  return asPostgresError(error)?.constraint;
}
