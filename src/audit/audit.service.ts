import { Injectable, Logger } from '@nestjs/common';

import { currentContext } from '../common/request-context';
import { DatabaseService } from '../database/database.service';
import type { SqlExecutor } from '../database/sql-executor';
import type { AuditEventRow, AuditRecord } from './audit.types';

/**
 * The audit trail.
 *
 * Two entry points, and choosing between them is a correctness decision rather
 * than a stylistic one:
 *
 *   `record(tx, …)`  — writes on the caller's transaction, so the audit row and
 *                      the money it describes commit or roll back together.
 *                      Everything that moves money uses this. An audit trail
 *                      that can disagree with the ledger is worse than none,
 *                      because it will be believed.
 *
 *   `recordDetached(…)` — writes on its own connection, for events that have no
 *                      surrounding transaction or that must survive one being
 *                      rolled back: a rejected webhook, a failed login, a
 *                      refused request. These are exactly the events an
 *                      attacker would like rolled back with their failure.
 *
 * Neither ever throws into the caller. A logging failure must not be able to
 * abort a settled payment or mask the original error.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly db: DatabaseService) {}

  async record(tx: SqlExecutor, entry: AuditRecord): Promise<void> {
    await this.write(tx, entry, /* swallow */ false);
  }

  async recordDetached(entry: AuditRecord): Promise<void> {
    await this.write(this.db.executor, entry, /* swallow */ true);
  }

  private async write(
    executor: SqlExecutor,
    entry: AuditRecord,
    swallow: boolean,
  ): Promise<void> {
    const context = currentContext();

    try {
      await executor.query(
        `INSERT INTO audit_events
           (event, actor_type, actor_id, entity_type, entity_id, action,
            request_id, entry_reference, ip, user_agent, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
        [
          entry.event,
          entry.actorType ?? context?.actorType ?? 'SYSTEM',
          entry.actorId ?? context?.userId ?? null,
          entry.entityType,
          entry.entityId,
          entry.action,
          context?.requestId ?? null,
          entry.entryReference ?? null,
          context?.ip ?? null,
          context?.userAgent ?? null,
          JSON.stringify(redact(entry.metadata ?? {})),
        ],
      );
    } catch (error) {
      /**
       * On the transactional path the error is rethrown: if the audit row
       * cannot be written, the money it describes should not move either, and
       * silently proceeding would produce exactly the untrustworthy history
       * this table exists to prevent.
       */
      this.logger.error(
        `Failed to write audit event "${entry.event}" for ${entry.entityType}:${entry.entityId}: ${String(error)}`,
      );
      if (!swallow) throw error;
    }
  }

  /** History for one entity, newest first. */
  async trail(
    entityType: string,
    entityId: string,
    limit = 100,
  ): Promise<AuditEventRow[]> {
    const { rows } = await this.db.query<AuditRow>(
      `SELECT id, event, actor_type, actor_id, entity_type, entity_id, action,
              request_id, entry_reference, ip, metadata, created_at
         FROM audit_events
        WHERE entity_type = $1 AND entity_id = $2
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [entityType, entityId, limit],
    );

    return rows.map(mapRow);
  }

  /**
   * Everything that happened under one request id, across every entity.
   *
   * This is the query that answers "what did this API call actually do" —
   * the reason the request id is stamped on the audit row in the first place.
   */
  async byRequestId(requestId: string): Promise<AuditEventRow[]> {
    const { rows } = await this.db.query<AuditRow>(
      `SELECT id, event, actor_type, actor_id, entity_type, entity_id, action,
              request_id, entry_reference, ip, metadata, created_at
         FROM audit_events
        WHERE request_id = $1
        ORDER BY created_at ASC, id ASC`,
      [requestId],
    );

    return rows.map(mapRow);
  }
}

interface AuditRow {
  id: string;
  event: string;
  actor_type: string;
  actor_id: string | null;
  entity_type: string;
  entity_id: string;
  action: string;
  request_id: string | null;
  entry_reference: string | null;
  ip: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
}

function mapRow(row: AuditRow): AuditEventRow {
  return {
    id: row.id,
    event: row.event,
    actorType: row.actor_type,
    actorId: row.actor_id ?? undefined,
    entityType: row.entity_type,
    entityId: row.entity_id,
    action: row.action,
    requestId: row.request_id ?? undefined,
    entryReference: row.entry_reference ?? undefined,
    ip: row.ip ?? undefined,
    metadata: row.metadata ?? {},
    createdAt: new Date(row.created_at),
  };
}

/**
 * Last line of defence against a secret reaching the audit table.
 *
 * Callers are expected not to pass credentials in the first place, but audit
 * metadata is the kind of field that accumulates `...dto` spreads over time, and
 * this table is long-lived by design — a token written here outlives the
 * incident that leaked it. Bank account numbers are masked rather than dropped,
 * because the last four digits are what makes a payout row identifiable during
 * a dispute.
 */
const SENSITIVE_KEY = /pass(word|phrase)|secret|token|api[_-]?key|authorization|signature|cvv|pin$/i;
const ACCOUNT_KEY = /account_?number|accountNumber|nuban|iban|card/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) {
      output[key] = '[redacted]';
    } else if (ACCOUNT_KEY.test(key) && typeof entry === 'string') {
      output[key] = maskTail(entry);
    } else {
      output[key] = redact(entry, depth + 1);
    }
  }
  return output;
}

function maskTail(value: string): string {
  return value.length <= 4
    ? value
    : `${'*'.repeat(value.length - 4)}${value.slice(-4)}`;
}
