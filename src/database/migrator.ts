import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import type { DatabaseDriver } from './sql-executor';

/**
 * A deliberately small forward-only migrator.
 *
 * Plain `.sql` files, applied in filename order, each inside its own
 * transaction together with the row that records it — so a migration and the
 * fact that it ran either both land or neither does. There is no down-migration
 * path: rolling a schema backwards in a system holding other people's money is
 * how data gets lost. Corrections go forward, as a new migration.
 *
 * Applied files are checksummed. Editing a migration that has already run
 * against an environment is caught at boot instead of silently diverging.
 */

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const MIGRATIONS_TABLE = 'schema_migrations';

export class Migrator {
  private readonly logger = new Logger(Migrator.name);

  private readonly directory: string;

  constructor(
    private readonly driver: DatabaseDriver,
    directory?: string,
  ) {
    this.directory = directory ?? resolveMigrationsDirectory();
  }

  async migrate(): Promise<MigrationResult> {
    await this.ensureMigrationsTable();

    const files = this.readMigrations();
    const applied = await this.fetchApplied();

    const result: MigrationResult = { applied: [], skipped: [] };

    for (const file of files) {
      const previous = applied.get(file.name);

      if (previous) {
        if (previous !== file.checksum) {
          throw new Error(
            `Migration "${file.name}" has changed since it was applied ` +
              `(recorded ${previous.slice(0, 12)}…, found ${file.checksum.slice(0, 12)}…). ` +
              'Add a new migration instead of editing an applied one.',
          );
        }
        result.skipped.push(file.name);
        continue;
      }

      const startedAt = Date.now();
      await this.driver.runScript(
        `${file.sql}\n\nINSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES (${quote(file.name)}, ${quote(file.checksum)});`,
      );

      this.logger.log(`Applied ${file.name} (${Date.now() - startedAt}ms)`);
      result.applied.push(file.name);
    }

    if (result.applied.length === 0) {
      this.logger.log(`Schema up to date (${result.skipped.length} migrations)`);
    }

    return result;
  }

  readMigrations(): MigrationFile[] {
    return readdirSync(this.directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => {
        const sql = readFileSync(join(this.directory, name), 'utf8');
        return {
          name,
          sql,
          // Normalised so a checkout with CRLF line endings does not read as a
          // different migration from the same file with LF.
          checksum: createHash('sha256')
            .update(sql.replace(/\r\n/g, '\n'))
            .digest('hex'),
        };
      });
  }

  private async ensureMigrationsTable(): Promise<void> {
    await this.driver.runScript(`
      CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
        name       text PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
  }

  private async fetchApplied(): Promise<Map<string, string>> {
    const { rows } = await this.driver.query<{ name: string; checksum: string }>(
      `SELECT name, checksum FROM ${MIGRATIONS_TABLE}`,
    );
    return new Map(rows.map((row) => [row.name, row.checksum]));
  }
}

/**
 * Migration names and checksums are derived from files on disk, not from user
 * input, but the values are still literal-escaped rather than concatenated
 * raw — the multi-statement path cannot bind parameters, so escaping is the
 * only correct option here.
 */
function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The .sql files sit next to this module once compiled (nest-cli copies them
 * into dist), but the test runner transpiles to ESM where `__dirname` does not
 * exist, and `tsx` runs straight from src. Probe the plausible locations rather
 * than assuming a single layout.
 */
function resolveMigrationsDirectory(): string {
  const candidates: string[] = [];

  if (typeof __dirname !== 'undefined') {
    candidates.push(join(__dirname, 'migrations'));
  }
  candidates.push(
    join(process.cwd(), 'src', 'database', 'migrations'),
    join(process.cwd(), 'dist', 'database', 'migrations'),
  );

  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `Could not locate the migrations directory. Looked in:\n${candidates.map((c) => `  - ${c}`).join('\n')}`,
    );
  }

  return found;
}
