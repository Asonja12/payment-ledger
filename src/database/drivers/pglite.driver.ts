import { Logger } from '@nestjs/common';

import type {
  DatabaseDriver,
  SqlExecutor,
  SqlResult,
  TransactionOptions,
} from '../sql-executor';

/**
 * PGlite — real Postgres 16 compiled to WebAssembly, running in-process.
 *
 * Why it is here:
 *   * The test suite gets genuine Postgres semantics with no Docker, no server
 *     and no shared state between runs. Deferred constraint triggers, plpgsql,
 *     SQLSTATEs, generated columns and `FILTER` clauses all behave exactly as
 *     they will in production, so the ledger invariants are actually proven
 *     rather than mocked away.
 *   * A reviewer can clone the repo and `DB_DRIVER=pglite npm start` to get a
 *     working service in one command.
 *
 * The one thing it does not reproduce is concurrency: PGlite is a single
 * backend and serialises every statement, so overlapping transactions queue
 * instead of contending. The row-level locking that makes the overdraft check
 * safe under real load is a Postgres guarantee — see
 * `ledger_apply_line_to_balance` in 0002_ledger_invariants.sql — and is
 * exercised against a real server via docker-compose.
 */

interface PGliteResults<TRow> {
  rows: TRow[];
  affectedRows?: number;
}

interface PGliteTransaction {
  query<TRow>(query: string, params?: unknown[]): Promise<PGliteResults<TRow>>;
  exec(query: string): Promise<unknown>;
  rollback(): Promise<void>;
}

interface PGliteInstance {
  waitReady: Promise<void>;
  query<TRow>(query: string, params?: unknown[]): Promise<PGliteResults<TRow>>;
  exec(query: string): Promise<unknown>;
  transaction<T>(fn: (tx: PGliteTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

type PGliteConstructor = new (options?: Record<string, unknown>) => PGliteInstance;

export interface PgliteDriverOptions {
  /** Omit for a purely in-memory database that vanishes with the process. */
  dataDir?: string;
}

export class PgliteDriver implements DatabaseDriver {
  readonly name = 'pglite';

  private readonly logger = new Logger(PgliteDriver.name);
  private db?: PGliteInstance;

  /**
   * PGlite serialises internally, but `transaction()` is not reentrant: issuing
   * a second BEGIN while one is open throws. Callers may legitimately nest (an
   * outer transaction calling a service that opens its own), so overlapping
   * transactions are chained through this promise instead.
   */
  private transactionQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PgliteDriverOptions = {}) {}

  async init(): Promise<void> {
    if (this.db) return;

    const PGlite = await loadPGlite();
    this.db = new PGlite({
      dataDir: this.options.dataDir,
      // Keep BIGINT as a string so the `Money` value object can parse it into a
      // `bigint`, matching how node-postgres is configured. Money must never
      // round-trip through a JavaScript number.
      parsers: { 20: (value: string) => value },
    });

    await this.db.waitReady;
    this.logger.log(
      `Embedded Postgres ready (${this.options.dataDir ?? 'in-memory'})`,
    );
  }

  async close(): Promise<void> {
    await this.db?.close();
    this.db = undefined;
  }

  async query<TRow = Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlResult<TRow>> {
    const result = await this.requireDb().query<TRow>(text, [...params]);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }

  async runScript(script: string): Promise<void> {
    const db = this.requireDb();
    const body = script.trimEnd().replace(/;?$/, ';');

    const run = async (): Promise<void> => {
      try {
        await db.exec(`BEGIN;\n${body}\nCOMMIT;`);
      } catch (error) {
        await db.exec('ROLLBACK;').catch(() => undefined);
        throw error;
      }
    };

    // Scripts share the transaction queue so they cannot interleave with a
    // transaction already in flight.
    const chained = this.transactionQueue.then(run, run);
    this.transactionQueue = chained.catch(() => undefined);
    return chained;
  }

  async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    _options: TransactionOptions = {},
  ): Promise<T> {
    const db = this.requireDb();

    const run = async (): Promise<T> =>
      db.transaction(async (tx) => {
        return fn({
          async query<TRow>(text: string, params: readonly unknown[] = []) {
            const result = await tx.query<TRow>(text, [...params]);
            return {
              rows: result.rows,
              rowCount: result.affectedRows ?? result.rows.length,
            };
          },
        });
      });

    // Chain onto the queue, and make sure one failed transaction does not
    // poison the ones behind it.
    const chained = this.transactionQueue.then(run, run);
    this.transactionQueue = chained.catch(() => undefined);
    return chained;
  }

  private requireDb(): PGliteInstance {
    if (!this.db) {
      throw new Error('PgliteDriver.init() must be awaited before querying');
    }
    return this.db;
  }
}

let cachedConstructor: PGliteConstructor | undefined;

async function loadPGlite(): Promise<PGliteConstructor> {
  if (cachedConstructor) return cachedConstructor;

  /**
   * Loaded lazily so a deployment running against real Postgres never pays for
   * it. `@electric-sql/pglite` ships as ESM; this file compiles to CommonJS,
   * where TypeScript down-levels `import()` into `require()` — which Node
   * resolves natively for ESM from 22.12 onwards (see `engines` in
   * package.json). Under the test runner it stays a genuine dynamic import.
   */
  const mod = (await import('@electric-sql/pglite')) as unknown as Record<
    string,
    unknown
  >;

  const ctor = (mod.PGlite ??
    (mod.default as Record<string, unknown> | undefined)?.PGlite) as
    | PGliteConstructor
    | undefined;

  if (!ctor) {
    throw new Error('Could not resolve the PGlite constructor from @electric-sql/pglite');
  }

  cachedConstructor = ctor;
  return ctor;
}
