import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import {
  DEFAULT_SEVERITY,
  type Discrepancy,
  type DiscrepancyInput,
  type DiscrepancyStatus,
  type ReconciliationScope,
} from './reconciliation.types';

@Injectable()
export class DiscrepanciesRepository {
  constructor(private readonly db: DatabaseService) {}

  async startRun(
    scope: ReconciliationScope,
    currency: string,
  ): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO reconciliation_runs (scope, currency) VALUES ($1, $2) RETURNING id`,
      [scope, currency],
    );
    return rows[0].id;
  }

  async finishRun(
    runId: string,
    result: {
      status: 'COMPLETED' | 'FAILED';
      checked: number;
      discrepancies: number;
      healed: number;
      error?: string;
    },
  ): Promise<void> {
    await this.db.query(
      `UPDATE reconciliation_runs
          SET status = $2, checked_count = $3, discrepancy_count = $4,
              healed_count = $5, error = $6, finished_at = now()
        WHERE id = $1`,
      [
        runId,
        result.status,
        result.checked,
        result.discrepancies,
        result.healed,
        result.error ?? null,
      ],
    );
  }

  /**
   * Records a discrepancy, or returns the existing open one.
   *
   * The partial unique index on `status = 'OPEN'` is what makes a reconciler
   * that runs every five minutes safe to leave running: the same unresolved
   * problem collapses onto one row instead of accumulating a row per sweep and
   * burying everything else in the queue.
   */
  async open(
    input: DiscrepancyInput,
    runId?: string,
    executor: SqlExecutor = this.db.executor,
  ): Promise<Discrepancy> {
    const severity = input.severity ?? DEFAULT_SEVERITY[input.kind];

    const { rows } = await executor.query<DiscrepancyRow>(
      `INSERT INTO reconciliation_discrepancies
         (run_id, kind, severity, entity_type, entity_id, expected, actual, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (kind, entity_type, entity_id) WHERE status = 'OPEN'
       DO UPDATE SET detail = EXCLUDED.detail,
                     actual = EXCLUDED.actual
       RETURNING id, run_id, kind, severity, entity_type, entity_id, expected,
                 actual, detail, status, resolution, resolution_entry,
                 resolved_by, resolved_at, created_at`,
      [
        runId ?? null,
        input.kind,
        severity,
        input.entityType,
        input.entityId,
        JSON.stringify(input.expected ?? {}),
        JSON.stringify(input.actual ?? {}),
        input.detail,
      ],
    );

    return mapRow(rows[0]);
  }

  /**
   * Marks a discrepancy as fixed by the reconciler itself.
   *
   * HEALED is a distinct status from RESOLVED on purpose: RESOLVED means a
   * human decided, HEALED means the system corrected itself. Collapsing the two
   * would hide how often automatic correction is happening, which is exactly
   * the number worth watching.
   */
  async heal(
    id: string,
    resolution: string,
    entryReference?: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE reconciliation_discrepancies
          SET status = 'HEALED', resolution = $2, resolution_entry = $3,
              resolved_by = 'reconciler', resolved_at = now()
        WHERE id = $1 AND status = 'OPEN'`,
      [id, resolution, entryReference ?? null],
    );
  }

  async resolve(
    id: string,
    status: 'RESOLVED' | 'IGNORED',
    resolution: string,
    resolvedBy: string,
  ): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE reconciliation_discrepancies
          SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now()
        WHERE id = $1 AND status = 'OPEN'`,
      [id, status, resolution, resolvedBy],
    );
    return rowCount > 0;
  }

  async list(
    filter: { status?: DiscrepancyStatus; kind?: string } = {},
    limit = 100,
  ): Promise<Discrepancy[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.kind) {
      params.push(filter.kind);
      conditions.push(`kind = $${params.length}`);
    }
    params.push(limit);

    const { rows } = await this.db.query<DiscrepancyRow>(
      `SELECT id, run_id, kind, severity, entity_type, entity_id, expected,
              actual, detail, status, resolution, resolution_entry,
              resolved_by, resolved_at, created_at
         FROM reconciliation_discrepancies
        ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
        ORDER BY
          CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END,
          created_at DESC
        LIMIT $${params.length}`,
      params,
    );

    return rows.map(mapRow);
  }

  async findById(id: string): Promise<Discrepancy | undefined> {
    const { rows } = await this.db.query<DiscrepancyRow>(
      `SELECT id, run_id, kind, severity, entity_type, entity_id, expected,
              actual, detail, status, resolution, resolution_entry,
              resolved_by, resolved_at, created_at
         FROM reconciliation_discrepancies WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapRow(rows[0]) : undefined;
  }
}

interface DiscrepancyRow {
  id: string;
  run_id: string | null;
  kind: Discrepancy['kind'];
  severity: Discrepancy['severity'];
  entity_type: string;
  entity_id: string;
  expected: Record<string, unknown> | null;
  actual: Record<string, unknown> | null;
  detail: string;
  status: DiscrepancyStatus;
  resolution: string | null;
  resolution_entry: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
}

function mapRow(row: DiscrepancyRow): Discrepancy {
  return {
    id: row.id,
    runId: row.run_id ?? undefined,
    kind: row.kind,
    severity: row.severity,
    entityType: row.entity_type,
    entityId: row.entity_id,
    expected: row.expected ?? {},
    actual: row.actual ?? {},
    detail: row.detail,
    status: row.status,
    resolution: row.resolution ?? undefined,
    resolutionEntry: row.resolution_entry ?? undefined,
    resolvedBy: row.resolved_by ?? undefined,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at) : undefined,
    createdAt: new Date(row.created_at),
  };
}
