import type { Money } from '../common/money';

export type AccountType =
  | 'ASSET'
  | 'LIABILITY'
  | 'EQUITY'
  | 'REVENUE'
  | 'EXPENSE';

export type LedgerDirection = 'DEBIT' | 'CREDIT';

export type AccountStatus = 'ACTIVE' | 'FROZEN' | 'CLOSED';

export type JournalEntryKind =
  | 'WALLET_FUNDING'
  | 'WALLET_TRANSFER'
  | 'WITHDRAWAL_RESERVE'
  | 'WITHDRAWAL_SETTLEMENT'
  | 'WITHDRAWAL_REVERSAL'
  | 'REVERSAL'
  | 'ADJUSTMENT';

/** The canonical codes for the platform's own accounts. */
export const SystemAccount = {
  paystackSettlement: (currency: string) => `system:asset:psp:paystack:${currency}`,
  flutterwaveSettlement: (currency: string) =>
    `system:asset:psp:flutterwave:${currency}`,
  payoutsPending: (currency: string) =>
    `system:liability:payouts_pending:${currency}`,
  feeRevenue: (currency: string) => `system:revenue:fees:${currency}`,
  providerFees: (currency: string) => `system:expense:psp_fees:${currency}`,
  openingBalances: (currency: string) =>
    `system:equity:opening_balances:${currency}`,
  wallet: (walletId: string) => `wallet:${walletId}`,
} as const;

export interface LedgerAccount {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  status: AccountStatus;
  normalBalance: LedgerDirection;
  allowsNegativeBalance: boolean;
  isSystem: boolean;
}

export interface AccountBalance {
  accountId: string;
  code: string;
  balance: Money;
  totalDebits: Money;
  totalCredits: Money;
  version: number;
  updatedAt: Date;
}

/** One leg of an entry, as supplied by a caller. */
export interface PostingLine {
  accountId: string;
  direction: LedgerDirection;
  amount: Money;
  narration?: string;
  metadata?: Record<string, unknown>;
}

export interface PostEntryCommand {
  /**
   * Globally unique business reference. The UNIQUE index on it is the ledger's
   * own idempotency guard, independent of the HTTP Idempotency-Key layer.
   */
  reference: string;
  kind: JournalEntryKind;
  currency: string;
  narration: string;
  lines: PostingLine[];
  metadata?: Record<string, unknown>;
  reversesEntryId?: string;
}

export interface PostedLine {
  id: string;
  sequence: number;
  accountId: string;
  accountCode: string;
  direction: LedgerDirection;
  amount: Money;
  balanceAfter: Money;
  narration?: string;
}

export interface PostedEntry {
  id: string;
  reference: string;
  kind: JournalEntryKind;
  currency: string;
  narration: string;
  metadata: Record<string, unknown>;
  postedAt: Date;
  lines: PostedLine[];
}

export interface TrialBalanceRow {
  accountId: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  debitBalance: Money;
  creditBalance: Money;
}

export interface TrialBalance {
  currency: string;
  rows: TrialBalanceRow[];
  totalDebits: Money;
  totalCredits: Money;
  /** The accounting proof: totals must match, or the ledger is corrupt. */
  balanced: boolean;
  generatedAt: Date;
}
