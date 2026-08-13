export type DiscrepancyKind =
  /** The provider settled it; no webhook ever arrived. Money owed to a user. */
  | 'MISSING_WEBHOOK'
  /** We recorded success; the provider does not agree. Money owed to us. */
  | 'PROVIDER_NOT_CONFIRMED'
  | 'AMOUNT_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'UNKNOWN_REFERENCE'
  | 'DUPLICATE_PROVIDER_EVENT'
  | 'UNEXPECTED_PROVIDER_STATUS'
  | 'STALE_PENDING'
  /** The ledger disagrees with itself. The most serious thing here. */
  | 'BALANCE_RECONCILIATION_ERROR';

export type DiscrepancySeverity = 'INFO' | 'WARNING' | 'CRITICAL';

export type DiscrepancyStatus = 'OPEN' | 'HEALED' | 'RESOLVED' | 'IGNORED';

export type ReconciliationScope = 'FUNDING' | 'PAYOUTS' | 'LEDGER' | 'ALL';

export interface DiscrepancyInput {
  kind: DiscrepancyKind;
  severity?: DiscrepancySeverity;
  entityType: string;
  entityId: string;
  expected?: Record<string, unknown>;
  actual?: Record<string, unknown>;
  detail: string;
}

export interface Discrepancy extends DiscrepancyInput {
  id: string;
  runId?: string;
  severity: DiscrepancySeverity;
  status: DiscrepancyStatus;
  resolution?: string;
  resolutionEntry?: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  createdAt: Date;
}

export interface ReconciliationReport {
  runId: string;
  scope: ReconciliationScope;
  currency: string;
  checked: number;
  discrepancies: Discrepancy[];
  healed: number;
  startedAt: Date;
  finishedAt: Date;
}

/**
 * Severity is a property of the *kind*, not of the caller's mood.
 *
 * CRITICAL is reserved for the two conditions that mean the books are wrong
 * rather than merely late: the ledger disagreeing with itself, and us having
 * told a customer their money moved when the provider says it did not.
 */
export const DEFAULT_SEVERITY: Record<DiscrepancyKind, DiscrepancySeverity> = {
  MISSING_WEBHOOK: 'WARNING',
  PROVIDER_NOT_CONFIRMED: 'CRITICAL',
  AMOUNT_MISMATCH: 'CRITICAL',
  CURRENCY_MISMATCH: 'CRITICAL',
  UNKNOWN_REFERENCE: 'WARNING',
  DUPLICATE_PROVIDER_EVENT: 'INFO',
  UNEXPECTED_PROVIDER_STATUS: 'WARNING',
  STALE_PENDING: 'WARNING',
  BALANCE_RECONCILIATION_ERROR: 'CRITICAL',
};
