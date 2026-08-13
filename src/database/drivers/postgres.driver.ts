import { Logger } from '@nestjs/common';
import { Pool, types as pgTypes, type PoolClient } from 'pg';

import {
  isRetryableSqlError,
  type DatabaseDriver,
  type SqlExecutor,
  type SqlResult,
  type TransactionOptions,
} from '../sql-executor';

/**
 * Money is stored as BIGINT. node-postgres would hand int8 back as a JavaScript
 * `number`, which silently loses precision past 2^53 — so we keep it as a
 * string and let the `Money` value object parse it into a `bigint`. This is a
 * process-wide setting and must be applied before any pool is opened.
 */
pgTypes.setTypeParser(pgTypes.builtins.INT8, (value: string) => value);

/**
 * Postgres also returns NUMERIC as a string for the same reason. Left as-is
 * deliberately; nothing in the money path uses NUMERIC, and aggregate results
 * are parsed explicitly at their call sites.
 */

export interface PostgresDriverOptions {
  connectionString: string;
  max: number;
  ssl: boolean;
  applicationName?: string;
  statementTimeoutMs?: number;
}

export class PostgresDriver implements DatabaseDriver {
  readonly name = 'postgres';

  private readonly logger = new Logger(PostgresDriver.name);
  private pool?: Pool;

  constructor(private readonly options: PostgresDriverOptions) {}

  async init(): Promise<void> {
    if (this.pool) return;

    this.pool = new Pool({
      connectionString: this.options.connectionString,
      max: this.options.max,
      ssl: this.options.ssl ? { rejectUnauthorized: false } : undefined,
      application_name: this.options.applicationName ?? 'payment-ledger',
      statement_timeout: this.options.statementTimeoutMs ?? 15_000,
      // A connection that cannot be established should fail fast rather than
      // hold a request open until the client gives up.
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
    });

    // An idle client erroring out (server restart, network blip) emits on the
    // pool. Without a listener Node treats it as an unhandled 'error' event and
    // takes the process down.
    this.pool.on('error', (error) => {
      this.logger.error(`Idle client error: ${error.message}`, error.stack);
    });

    const client = await this.pool.connect();
    try {
      await client.query('SELECT 1');
      this.logger.log('Connected to Postgres');
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool?.end();
    this.pool = undefined;
  }

  async query<TRow = Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlResult<TRow>> {
    const result = await this.requirePool().query(text, params as unknown[]);
    return { rows: result.rows as TRow[], rowCount: result.rowCount ?? 0 };
  }

  async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const { isolationLevel = 'READ COMMITTED', readOnly = false, retries = 2 } =
      options;

    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const client = await this.requirePool().connect();
      try {
        await client.query(
          `BEGIN ISOLATION LEVEL ${isolationLevel}${readOnly ? ' READ ONLY' : ''}`,
        );
        const result = await fn(wrapClient(client));
        // Deferred constraint triggers — the "does this entry balance" check —
        // fire here. A COMMIT can therefore still throw, and must be allowed to.
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        lastError = error;

        if (attempt < retries && isRetryableSqlError(error)) {
          const backoffMs = 10 * 2 ** attempt + Math.floor(Math.random() * 10);
          this.logger.warn(
            `Transaction aborted (attempt ${attempt + 1}/${retries + 1}); retrying in ${backoffMs}ms`,
          );
          await sleep(backoffMs);
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }

    throw lastError;
  }

  async runScript(script: string): Promise<void> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      // Called without a values array so node-postgres uses the simple query
      // protocol, which accepts several statements in one round trip and
      // parses dollar-quoted function bodies server-side.
      await client.query(script);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private requirePool(): Pool {
    if (!this.pool) {
      throw new Error('PostgresDriver.init() must be awaited before querying');
    }
    return this.pool;
  }
}

function wrapClient(client: PoolClient): SqlExecutor {
  return {
    async query<TRow>(text: string, params: readonly unknown[] = []) {
      const result = await client.query(text, params as unknown[]);
      return { rows: result.rows as TRow[], rowCount: result.rowCount ?? 0 };
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
