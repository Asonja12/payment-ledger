/* eslint-disable no-console */
import 'dotenv/config';

import { loadAppConfig } from '../config/app-config';
import { PgliteDriver } from './drivers/pglite.driver';
import { PostgresDriver } from './drivers/postgres.driver';
import { Migrator } from './migrator';
import type { DatabaseDriver } from './sql-executor';

/**
 * `npm run migrate`
 *
 * Deliberately standalone: applying schema changes should not require booting
 * the HTTP application, its provider clients, or its background work.
 */
async function main(): Promise<void> {
  const config = loadAppConfig();

  const driver: DatabaseDriver =
    config.DB_DRIVER === 'pglite'
      ? new PgliteDriver({ dataDir: config.PGLITE_DATA_DIR })
      : new PostgresDriver({
          connectionString: config.DATABASE_URL as string,
          max: 2,
          ssl: config.DATABASE_SSL,
          applicationName: 'payment-ledger-migrate',
        });

  await driver.init();

  try {
    const result = await new Migrator(driver).migrate();

    if (result.applied.length === 0) {
      console.log(`Nothing to apply — ${result.skipped.length} migration(s) already recorded.`);
    } else {
      console.log(`Applied ${result.applied.length} migration(s):`);
      for (const name of result.applied) console.log(`  + ${name}`);
    }
  } finally {
    await driver.close();
  }
}

main().catch((error: unknown) => {
  console.error('Migration failed:');
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
