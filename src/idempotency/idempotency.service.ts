import { createHash } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import {
  IdempotencyKeyReusedException,
  IdempotentRequestInProgressException,
} from '../common/exceptions';
import { currentRequestId } from '../common/request-context';
import { DatabaseService } from '../database/database.service';

/**
 * How long a claim is honoured before a retry may take it over.
 *
 * Comfortably longer than any request this API serves (the slowest is a
 * withdrawal, bounded by the provider client's 15s timeout plus retries), so a
 * takeover only ever happens after a genuine crash rather than racing a slow
 * but healthy request.
 */
const LEASE_SECONDS = 90;

export interface IdempotentOutcome<T> {
  replayed: boolean;
  status: number;
  body: T;
}

interface KeyRow {
  id: string;
  request_hash: string;
  status: 'IN_PROGRESS' | 'COMPLETED';
  response_status: number | null;
  response_body: unknown;
}

/**
 * Idempotency for money-moving endpoints.
 *
 * The contract clients get:
 *   * Same key, same body, first call        -> executes
 *   * Same key, same body, call still running -> 409, retry shortly
 *   * Same key, same body, already finished   -> the original response, replayed
 *   * Same key, *different* body              -> 422, refuses to guess
 *
 * The claim is a plain INSERT against a UNIQUE(user_id, scope, key) index, so
 * the race is settled by Postgres rather than by a read-then-write in the
 * application. Two simultaneous requests with the same key cannot both proceed:
 * exactly one INSERT survives, the other gets 23505 and is routed to the replay
 * path. This is what stops a double-tapped "Send" button from moving money
 * twice.
 */
@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Runs `operation` at most once per (user, scope, key).
   *
   * The record is committed *before* the operation runs and updated after, in
   * separate transactions on purpose: if they shared one, the claim would
   * vanish on rollback and a retry storm could execute the body repeatedly.
   */
  async execute<T>(
    params: {
      userId: string;
      scope: string;
      key: string;
      requestBody: unknown;
      successStatus?: number;
    },
    operation: () => Promise<T>,
  ): Promise<IdempotentOutcome<T>> {
    const { userId, scope, key, successStatus = 200 } = params;
    const requestHash = hashRequest(params.requestBody);

    const claimed = await this.claim(userId, scope, key, requestHash);

    if (!claimed) {
      return this.replay<T>(userId, scope, key, requestHash);
    }

    try {
      const result = await operation();
      await this.complete(userId, scope, key, successStatus, result);
      return { replayed: false, status: successStatus, body: result };
    } catch (error) {
      /**
       * Release the key so the caller can correct the request and retry with
       * the same key. Holding it would strand them behind a permanent 409 for
       * a failure that never moved any money.
       *
       * A key is only ever *kept* on success — which is the direction that
       * matters, because a retained key after a successful posting is what
       * prevents the double-spend.
       */
      await this.release(userId, scope, key);
      throw error;
    }
  }

  /**
   * Takes the claim, or reports that someone else holds it.
   *
   * The insert is the race resolver: two simultaneous requests with the same key
   * cannot both win a UNIQUE index, so exactly one proceeds and the other is
   * routed to the replay path.
   *
   * The `ON CONFLICT` branch handles the failure mode the original design could
   * not: a process that died between claiming and completing left the row
   * IN_PROGRESS until it expired, and every retry for the next 24 hours got a
   * 409 for an operation that never happened. The claim is now a short lease,
   * and a lapsed lease may be taken over — but *only* while the row is still
   * IN_PROGRESS. A COMPLETED row is never reclaimed at any age, which is what
   * keeps the actual double-spend guarantee intact.
   *
   * The lease is deliberately short relative to the key's 24-hour lifetime: it
   * bounds how long a crash can block a legitimate retry, not how long the
   * result stays replayable.
   */
  private async claim(
    userId: string,
    scope: string,
    key: string,
    requestHash: string,
  ): Promise<boolean> {
    const { rows } = await this.db.query<{ id: string; attempts: number }>(
      `INSERT INTO idempotency_keys
         (user_id, scope, key, request_hash, request_id, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5,
               now() + ($6::text || ' seconds')::interval)
       ON CONFLICT (user_id, scope, key) DO UPDATE
          SET lease_expires_at = now() + ($6::text || ' seconds')::interval,
              attempts         = idempotency_keys.attempts + 1,
              request_id       = EXCLUDED.request_id
        WHERE idempotency_keys.status = 'IN_PROGRESS'
          AND idempotency_keys.lease_expires_at < now()
          -- A takeover must not silently run a *different* request under a key
          -- someone else claimed. A body mismatch falls through to the replay
          -- path, which reports IDEMPOTENCY_KEY_REUSED.
          AND idempotency_keys.request_hash = EXCLUDED.request_hash
       RETURNING id, attempts`,
      [
        userId,
        scope,
        key,
        requestHash,
        currentRequestId() ?? null,
        String(LEASE_SECONDS),
      ],
    );

    const claimed = rows[0];
    if (!claimed) return false;

    if (Number(claimed.attempts) > 1) {
      this.logger.warn(
        `Took over a lapsed idempotency lease for "${key}" on ${scope} ` +
          `(attempt ${claimed.attempts}); the previous attempt did not complete`,
      );
      await this.audit.recordDetached({
        event: 'idempotency.lease_taken_over',
        entityType: 'idempotency_key',
        entityId: `${scope}:${key}`,
        action: 'UPDATE',
        actorId: userId,
        metadata: { scope, attempts: Number(claimed.attempts) },
      });
    }

    return true;
  }

  private async replay<T>(
    userId: string,
    scope: string,
    key: string,
    requestHash: string,
  ): Promise<IdempotentOutcome<T>> {
    const { rows } = await this.db.query<KeyRow>(
      `SELECT id, request_hash, status, response_status, response_body
         FROM idempotency_keys
        WHERE user_id = $1 AND scope = $2 AND key = $3`,
      [userId, scope, key],
    );

    const record = rows[0];

    // Lost between the failed INSERT and this read — expired, or released by a
    // concurrent failure. Treat as a transient conflict rather than inventing
    // a result.
    if (!record) throw new IdempotentRequestInProgressException(key);

    if (record.request_hash !== requestHash) {
      this.logger.warn(
        `Idempotency-Key "${key}" reused on ${scope} with a different body`,
      );
      await this.audit.recordDetached({
        event: 'idempotency.conflict',
        entityType: 'idempotency_key',
        entityId: `${scope}:${key}`,
        action: 'REJECT',
        actorId: userId,
        // The bodies themselves are not recorded — one of them is by definition
        // an unexpected payload, and the hashes are enough to prove they differ.
        metadata: { scope, reason: 'REQUEST_BODY_MISMATCH' },
      });
      throw new IdempotencyKeyReusedException(key);
    }

    if (record.status === 'IN_PROGRESS') {
      throw new IdempotentRequestInProgressException(key);
    }

    await this.audit.recordDetached({
      event: 'idempotency.replayed',
      entityType: 'idempotency_key',
      entityId: `${scope}:${key}`,
      action: 'EXECUTE',
      actorId: userId,
      metadata: { scope, replayedStatus: record.response_status },
    });

    return {
      replayed: true,
      status: record.response_status ?? 200,
      body: record.response_body as T,
    };
  }

  private async complete(
    userId: string,
    scope: string,
    key: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    await this.db.query(
      `UPDATE idempotency_keys
          SET status = 'COMPLETED',
              response_status = $4,
              response_body = $5::jsonb,
              completed_at = now()
        WHERE user_id = $1 AND scope = $2 AND key = $3`,
      [userId, scope, key, status, JSON.stringify(body ?? null)],
    );
  }

  private async release(
    userId: string,
    scope: string,
    key: string,
  ): Promise<void> {
    await this.db
      .query(
        `DELETE FROM idempotency_keys
          WHERE user_id = $1 AND scope = $2 AND key = $3 AND status = 'IN_PROGRESS'`,
        [userId, scope, key],
      )
      .catch((error: unknown) => {
        // Never let cleanup mask the original failure.
        this.logger.error(
          `Failed to release idempotency key "${key}": ${String(error)}`,
        );
      });
  }

  /** Housekeeping for a scheduled job; keys are only useful for their TTL. */
  async purgeExpired(): Promise<number> {
    const { rowCount } = await this.db.query(
      'DELETE FROM idempotency_keys WHERE expires_at < now()',
    );
    return rowCount;
  }
}

/**
 * Hashes the request body with object keys sorted, so `{a:1,b:2}` and
 * `{b:2,a:1}` are recognised as the same request. Without the canonical
 * ordering a client that serialises its JSON differently between attempts would
 * get a spurious "key reused" error on a legitimate retry.
 */
export function hashRequest(body: unknown): string {
  return createHash('sha256').update(canonicalise(body)).digest('hex');
}

function canonicalise(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalise).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`);

  return `{${entries.join(',')}}`;
}
