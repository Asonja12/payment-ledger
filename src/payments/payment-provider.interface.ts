import type { Money } from '../common/money';

export type ProviderName = 'paystack' | 'flutterwave';

/**
 * What the rest of the service is allowed to know about a payment provider.
 *
 * Everything provider-shaped stops at this boundary: Paystack quotes amounts in
 * kobo while Flutterwave quotes them in naira, one signs webhooks with
 * HMAC-SHA512 while the other compares a shared secret, and their event names
 * agree on nothing. All of that is normalised by the adapters, so the ledger
 * and the wallet flows never branch on which provider is in use.
 */

export interface InitializeChargeInput {
  /** Our reference. Providers echo it back on the webhook. */
  reference: string;
  amount: Money;
  email: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface InitializeChargeResult {
  authorizationUrl: string;
  providerReference: string;
  raw: unknown;
}

export interface CreatePayoutInput {
  reference: string;
  amount: Money;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  narration: string;
}

export interface CreatePayoutResult {
  providerReference: string;
  /**
   * Payouts are asynchronous almost everywhere; PENDING is the normal answer
   * and the webhook decides the outcome.
   */
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  raw: unknown;
}

/** Provider-specific events, mapped onto the handful this service acts on. */
export type WebhookEventKind =
  | 'CHARGE_SUCCEEDED'
  | 'CHARGE_FAILED'
  | 'PAYOUT_SUCCEEDED'
  | 'PAYOUT_FAILED'
  | 'PAYOUT_REVERSED'
  | 'UNKNOWN';

export interface NormalizedWebhookEvent {
  provider: ProviderName;
  /** Stable per delivery — the dedupe key for redeliveries. */
  eventId: string;
  eventType: string;
  kind: WebhookEventKind;
  /** Our own reference, as echoed back by the provider. */
  reference?: string;
  providerReference?: string;
  amount?: Money;
  currency?: string;
  failureReason?: string;
  raw: Record<string, unknown>;
}

/**
 * What the provider says about a transaction when we ask it directly.
 *
 * Reconciliation needs a pull channel, not just the push one: a webhook that
 * was never delivered cannot be detected by waiting for it. `UNKNOWN` is a
 * distinct answer from `FAILED` and the two must not be collapsed — "the
 * provider has never heard of this reference" and "the provider tried and it
 * failed" call for opposite responses.
 */
export interface ProviderTransactionStatus {
  found: boolean;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  providerReference?: string;
  amount?: Money;
  currency?: string;
  failureReason?: string;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: ProviderName;

  initializeCharge(
    input: InitializeChargeInput,
  ): Promise<InitializeChargeResult>;

  createPayout(input: CreatePayoutInput): Promise<CreatePayoutResult>;

  /**
   * Authoritative status of a charge, by our own reference.
   *
   * Optional: a provider adapter without it simply cannot participate in
   * funding reconciliation, and the reconciler skips it rather than guessing.
   */
  fetchCharge?(reference: string): Promise<ProviderTransactionStatus>;

  /** Authoritative status of a payout, by our own reference. */
  fetchPayout?(reference: string): Promise<ProviderTransactionStatus>;

  /**
   * Verifies a webhook against the *raw* request body.
   *
   * It must be the raw bytes: re-serialising parsed JSON changes key order and
   * whitespace, which changes the HMAC, which fails every signature. This is
   * the single most common way a webhook integration breaks.
   */
  verifySignature(rawBody: Buffer, headers: Record<string, unknown>): boolean;

  parseWebhook(payload: Record<string, unknown>): NormalizedWebhookEvent;
}

export const PAYMENT_PROVIDERS = Symbol('PAYMENT_PROVIDERS');
