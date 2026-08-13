import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';

import { Money } from '../common/money';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { ProviderHttpClient } from './http-client';
import { readNumber, readObject, readString } from './payload';
import type {
  CreatePayoutInput,
  CreatePayoutResult,
  InitializeChargeInput,
  InitializeChargeResult,
  NormalizedWebhookEvent,
  PaymentProvider,
  ProviderTransactionStatus,
  WebhookEventKind,
} from './payment-provider.interface';

/**
 * Paystack adapter.
 *
 * Conventions that matter and are easy to get wrong:
 *   * Amounts are integer **kobo** on the wire, which happily matches the
 *     ledger's minor-unit representation — no conversion, no rounding.
 *   * Webhooks are signed as HMAC-SHA512 of the raw request body, keyed on the
 *     *secret* key, hex-encoded, in `x-paystack-signature`.
 *   * Payouts are two calls: create a transfer recipient, then initiate the
 *     transfer against the recipient code.
 */
@Injectable()
export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack' as const;

  private readonly logger = new Logger(PaystackProvider.name);
  private readonly http: ProviderHttpClient;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.http = new ProviderHttpClient(
      'Paystack',
      config.PAYSTACK_BASE_URL,
      () => ({ authorization: `Bearer ${config.PAYSTACK_SECRET_KEY}` }),
    );
  }

  async initializeCharge(
    input: InitializeChargeInput,
  ): Promise<InitializeChargeResult> {
    const response = await this.http.request<{
      status: boolean;
      message: string;
      data: { authorization_url: string; access_code: string; reference: string };
    }>({
      method: 'POST',
      path: '/transaction/initialize',
      body: {
        email: input.email,
        // Already minor units on both sides.
        amount: input.amount.toNumber(),
        currency: input.amount.currency,
        reference: input.reference,
        callback_url: input.callbackUrl ?? this.config.PAYSTACK_CALLBACK_URL,
        metadata: input.metadata ?? {},
      },
    });

    return {
      authorizationUrl: response.data.authorization_url,
      providerReference: response.data.reference,
      raw: response,
    };
  }

  async createPayout(input: CreatePayoutInput): Promise<CreatePayoutResult> {
    const recipient = await this.http.request<{
      data: { recipient_code: string };
    }>({
      method: 'POST',
      path: '/transferrecipient',
      body: {
        type: 'nuban',
        name: input.accountName,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: input.amount.currency,
      },
    });

    const transfer = await this.http.request<{
      data: { transfer_code: string; reference: string; status: string };
    }>({
      method: 'POST',
      path: '/transfer',
      body: {
        source: 'balance',
        amount: input.amount.toNumber(),
        recipient: recipient.data.recipient_code,
        reason: input.narration,
        reference: input.reference,
        currency: input.amount.currency,
      },
      // Never retried: a transfer that timed out may still have been accepted,
      // and a second attempt would be a second payout.
      retries: 0,
    });

    return {
      providerReference: transfer.data.transfer_code ?? transfer.data.reference,
      status: mapPayoutStatus(transfer.data.status),
      raw: transfer,
    };
  }

  /**
   * Asks Paystack what actually happened to a charge.
   *
   * The pull side of reconciliation. A 404 is a *finding*, not an error: it
   * means we hold a reference the provider has never seen, which is a real
   * discrepancy worth recording rather than an exception worth throwing.
   */
  async fetchCharge(reference: string): Promise<ProviderTransactionStatus> {
    const response = await this.http.request<{
      status: boolean;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        reference?: string;
        id?: number | string;
        gateway_response?: string;
      };
    }>({
      method: 'GET',
      path: `/transaction/verify/${encodeURIComponent(reference)}`,
      // Read-only, so retrying is safe and worth doing: a reconciler that gives
      // up on one flaky GET leaves a real discrepancy undetected.
      retries: 2,
    });

    const data = response.data ?? {};
    if (!response.status || data.status === undefined) {
      return { found: false, status: 'UNKNOWN', raw: response };
    }

    const currency = data.currency ?? this.config.DEFAULT_CURRENCY;

    return {
      found: true,
      status: mapChargeStatus(data.status),
      providerReference: data.id !== undefined ? String(data.id) : data.reference,
      // Kobo on the wire, kobo in the ledger.
      amount:
        typeof data.amount === 'number' && Number.isInteger(data.amount)
          ? Money.of(data.amount, currency)
          : undefined,
      currency,
      failureReason: data.gateway_response,
      raw: response,
    };
  }

  async fetchPayout(reference: string): Promise<ProviderTransactionStatus> {
    const response = await this.http.request<{
      status: boolean;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        transfer_code?: string;
        reason?: string;
      };
    }>({
      method: 'GET',
      path: `/transfer/verify/${encodeURIComponent(reference)}`,
      retries: 2,
    });

    const data = response.data ?? {};
    if (!response.status || data.status === undefined) {
      return { found: false, status: 'UNKNOWN', raw: response };
    }

    const currency = data.currency ?? this.config.DEFAULT_CURRENCY;

    return {
      found: true,
      status: mapTransferStatus(data.status),
      providerReference: data.transfer_code,
      amount:
        typeof data.amount === 'number' && Number.isInteger(data.amount)
          ? Money.of(data.amount, currency)
          : undefined,
      currency,
      failureReason: data.reason,
      raw: response,
    };
  }

  /**
   * HMAC-SHA512 over the raw body, compared in constant time.
   *
   * `timingSafeEqual` throws on length mismatch, so both sides are digested to
   * a fixed width first — that also removes the length check as a side channel.
   */
  verifySignature(rawBody: Buffer, headers: Record<string, unknown>): boolean {
    const provided = headerValue(headers, 'x-paystack-signature');
    if (!provided) return false;

    if (!this.config.PAYSTACK_SECRET_KEY) {
      this.logger.error(
        'PAYSTACK_SECRET_KEY is not configured; refusing to accept webhooks',
      );
      return false;
    }

    const expected = createHmac('sha512', this.config.PAYSTACK_SECRET_KEY)
      .update(rawBody)
      .digest('hex');

    return constantTimeEquals(expected, provided);
  }

  parseWebhook(payload: Record<string, unknown>): NormalizedWebhookEvent {
    const eventType = readString(payload.event) ?? 'unknown';
    const data = readObject(payload.data);
    const currency = readString(data.currency) ?? this.config.DEFAULT_CURRENCY;

    // Paystack sends kobo — integer minor units, the same unit the ledger uses.
    const rawAmount = readNumber(data.amount);
    const amount =
      rawAmount !== undefined && Number.isInteger(rawAmount)
        ? Money.of(rawAmount, currency)
        : undefined;

    return {
      provider: this.name,
      eventId: buildEventId(eventType, data, payload),
      eventType,
      kind: mapEventKind(eventType),
      reference: readString(data.reference),
      providerReference:
        readString(data.transfer_code) ?? readString(data.id),
      amount,
      currency,
      failureReason:
        readString(data.gateway_response) ?? readString(data.reason),
      raw: payload,
    };
  }
}

function mapEventKind(eventType: string): WebhookEventKind {
  switch (eventType) {
    case 'charge.success':
      return 'CHARGE_SUCCEEDED';
    case 'charge.failed':
      return 'CHARGE_FAILED';
    case 'transfer.success':
      return 'PAYOUT_SUCCEEDED';
    case 'transfer.failed':
      return 'PAYOUT_FAILED';
    case 'transfer.reversed':
      return 'PAYOUT_REVERSED';
    default:
      return 'UNKNOWN';
  }
}

/** Paystack charge states, as returned by /transaction/verify. */
function mapChargeStatus(status: string): ProviderTransactionStatus['status'] {
  switch (String(status).toLowerCase()) {
    case 'success':
      return 'SUCCEEDED';
    case 'failed':
    case 'reversed':
      return 'FAILED';
    case 'ongoing':
    case 'pending':
    case 'processing':
    case 'queued':
      return 'PENDING';
    case 'abandoned':
      // Not a failure the customer can be told about and not a success:
      // abandoned checkouts never charged anything, so nothing is owed either
      // way and the intent is left for the operator to expire.
      return 'FAILED';
    default:
      return 'UNKNOWN';
  }
}

function mapTransferStatus(status: string): ProviderTransactionStatus['status'] {
  switch (String(status).toLowerCase()) {
    case 'success':
      return 'SUCCEEDED';
    case 'failed':
    case 'reversed':
    case 'abandoned':
      return 'FAILED';
    case 'pending':
    case 'otp':
    case 'processing':
      return 'PENDING';
    default:
      return 'UNKNOWN';
  }
}

function mapPayoutStatus(status: string): CreatePayoutResult['status'] {
  switch (status) {
    case 'success':
      return 'SUCCEEDED';
    case 'failed':
    case 'abandoned':
      return 'FAILED';
    default:
      return 'PENDING';
  }
}

/**
 * Paystack does not send a delivery id header, so the dedupe key is the event
 * name plus the object id. Where even that is missing, a digest of the payload
 * still makes an identical redelivery collapse onto the same row.
 */
function buildEventId(
  eventType: string,
  data: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const id = readString(data.id);
  if (id !== undefined) return `${eventType}:${id}`;

  const digest = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 32);
  return `${eventType}:${digest}`;
}

function headerValue(
  headers: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** Length-independent constant-time comparison of two strings. */
export function constantTimeEquals(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}
