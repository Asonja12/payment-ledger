import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { PgliteDriver } from './drivers/pglite.driver';
import { PostgresDriver } from './drivers/postgres.driver';
import { Migrator } from './migrator';
import type {
  DatabaseDriver,
  SqlExecutor,
  SqlResult,
  TransactionOptions,
} from './sql-executor';

/**
 * The single entry point to the database.
 *
 * Repositories never receive this service — they receive a `SqlExecutor`, which
 * is either the pool or an open transaction. Making the executor an explicit
 * argument on every repository method is what guarantees that a multi-step
 * money movement cannot accidentally run half inside a transaction and half
 * outside it: there is no ambient connection to fall back to.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly driver: DatabaseDriver;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.driver = createDriver(config);
  }

  async onModuleInit(): Promise<void> {
    await this.driver.init();

    if (this.config.RUN_MIGRATIONS_ON_BOOT) {
      await this.runMigrations();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.driver.close();
  }

  async runMigrations(): Promise<void> {
    const result = await new Migrator(this.driver).migrate();
    if (result.applied.length > 0) {
      this.logger.log(`Applied ${result.applied.length} migration(s)`);
    }
  }

  /** The non-transactional executor. Fine for reads; never for money movement. */
  get executor(): SqlExecutor {
    return this.driver;
  }

  get driverName(): string {
    return this.driver.name;
  }

  query<TRow = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<SqlResult<TRow>> {
    return this.driver.query<TRow>(text, params);
  }

  /**
   * Runs `fn` inside a transaction, retrying transient serialization failures.
   *
   * `fn` must be side-effect free outside the database: it can be invoked more
   * than once. Provider API calls belong before or after this boundary, never
   * inside it.
   */
  transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    return this.driver.transaction(fn, options);
  }

  /** Liveness probe used by the health endpoint. */
  async ping(): Promise<boolean> {
    const { rows } = await this.driver.query<{ ok: number }>('SELECT 1 AS ok');
    return rows[0]?.ok === 1;
  }
}

function createDriver(config: AppConfig): DatabaseDriver {
  if (config.DB_DRIVER === 'pglite') {
    return new PgliteDriver({ dataDir: config.PGLITE_DATA_DIR });
  }

  return new PostgresDriver({
    connectionString: config.DATABASE_URL as string,
    max: config.DATABASE_POOL_MAX,
    ssl: config.DATABASE_SSL,
    applicationName: 'payment-ledger',
  });
}
