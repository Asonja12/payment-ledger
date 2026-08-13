import { randomBytes } from 'node:crypto';

/**
 * Business references.
 *
 * Format: `PREFIX_<base36 timestamp>_<random>` — e.g. `TRF_M2K9XQ_7F3A9C21`.
 *
 * Time-ordered so references sort chronologically and are pleasant to scan in a
 * support conversation, with 8 hex characters of entropy so they cannot be
 * guessed or enumerated. The uniqueness guarantee is not the randomness though:
 * it is the UNIQUE index on `journal_entries.reference`.
 */

export const ReferencePrefix = {
  funding: 'FND',
  transfer: 'TRF',
  withdrawal: 'WDL',
  withdrawalSettlement: 'WDS',
  withdrawalReversal: 'WDR',
  reversal: 'REV',
  adjustment: 'ADJ',
} as const;

export type ReferencePrefixValue =
  (typeof ReferencePrefix)[keyof typeof ReferencePrefix];

export function generateReference(prefix: ReferencePrefixValue): string {
  const timestamp = Date.now().toString(36).toUpperCase();
  const entropy = randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}_${timestamp}_${entropy}`;
}

/**
 * Derives a deterministic child reference from a parent.
 *
 * A withdrawal's settlement entry must land exactly once no matter how many
 * times the provider redelivers the webhook. Deriving the reference from the
 * payout rather than generating a fresh one means a duplicate delivery collides
 * with the UNIQUE index instead of posting a second entry — the ledger itself
 * becomes the idempotency check.
 */
export function deriveReference(
  parentReference: string,
  suffix: 'SETTLE' | 'REVERSE' | 'CREDIT',
): string {
  return `${parentReference}#${suffix}`;
}
