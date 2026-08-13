/**
 * The audit vocabulary.
 *
 * Event names are a closed union rather than free text so that a dashboard,
 * an alert rule or a retention policy can be written against them without
 * discovering a new spelling of `transfer.complete` six months later.
 */

export type AuditActorType =
  | 'USER'
  | 'ADMIN'
  | 'SYSTEM'
  | 'PROVIDER'
  | 'ANONYMOUS';

export type AuditAction = 'CREATE' | 'UPDATE' | 'EXECUTE' | 'DELETE' | 'REJECT';

export type AuditEventName =
  // identity
  | 'user.registered'
  | 'user.login.succeeded'
  | 'user.login.failed'
  // wallets
  | 'wallet.created'
  | 'wallet.frozen'
  | 'wallet.unfrozen'
  | 'wallet.closed'
  // money movement
  | 'transfer.completed'
  | 'transfer.rejected'
  | 'funding.initiated'
  | 'funding.credited'
  | 'funding.failed'
  | 'withdrawal.initiated'
  | 'withdrawal.reserved'
  | 'withdrawal.settled'
  | 'withdrawal.reversed'
  | 'ledger.entry.posted'
  | 'ledger.entry.reversed'
  // webhooks
  | 'webhook.received'
  | 'webhook.rejected'
  | 'webhook.processed'
  | 'webhook.failed'
  | 'webhook.duplicate'
  | 'webhook.dead_lettered'
  | 'webhook.replayed'
  // idempotency
  | 'idempotency.replayed'
  | 'idempotency.conflict'
  | 'idempotency.lease_taken_over'
  // reconciliation and administration
  | 'reconciliation.started'
  | 'reconciliation.completed'
  | 'reconciliation.discrepancy'
  | 'reconciliation.healed'
  | 'discrepancy.resolved'
  | 'admin.action';

export interface AuditRecord {
  event: AuditEventName;
  entityType: string;
  entityId: string;
  action: AuditAction;

  /** Defaults to the ambient request context when omitted. */
  actorType?: AuditActorType;
  actorId?: string;

  /** The journal entry this event produced, when it produced one. */
  entryReference?: string;

  metadata?: Record<string, unknown>;
}

export interface AuditEventRow {
  id: string;
  event: string;
  actorType: string;
  actorId?: string;
  entityType: string;
  entityId: string;
  action: string;
  requestId?: string;
  entryReference?: string;
  ip?: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
}
