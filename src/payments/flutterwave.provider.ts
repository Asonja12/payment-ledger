import { createHash } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';

import { Money } from '../common/money';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { ProviderHttpClient } from './http-client';
import { readObject, readString } from './payload';
import { constantTimeEquals } from './paystack.provider';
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
 * Flutterwave (v3) adapter.
 *
 * Where it differs from Paystack, and why each difference matters here:
 *   * Amounts are quoted in **major** units as decimals ("1500.75"), not minor
 *     units. They are parsed through `Money.fromMajorString`, which refuses
 *     excess precision rather than rounding it into someone's balance.
 *   * Webhooks are not signed. Flutterwave sends back the "Secret hash" you
 *     configured in the dashboard, verbatim, in the `verif-hash` header. That
 *     is a shared secret rather than a signature, so it proves the sender knows
 *     the secret but says nothing about the body — which is exactly why the
 *     event handler re-checks the amount against our own record instead of
 *     trusting the payload.
 *   * Our reference travels as `tx_ref` on charges and `reference` on
 *     transfers.
 */
@Injectable()
export class FlutterwaveProvider implements PaymentProvider {
  readonly name = 'flutterwave' as const;

  private readonly logger = new Logger(FlutterwaveProvider.name);
  private readonly http: ProviderHttpClient;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.http = new ProviderHttpClient(
      'Flutterwave',
      config.FLUTTERWAVE_BASE_URL,
      () => ({ authorization: `Bearer ${config.FLUTTERWAVE_SECRET_KEY}` }),
    );
  }

  async initializeCharge(
    input: InitializeChargeInput,
  ): Promise<InitializeChargeResult> {
    const response = await this.http.request<{
      status: string;
      message: string;
      data: { link: string };
    }>({
      method: 'POST',
      path: '/payments',
      body: {
        tx_ref: input.reference,
        // Major units, as a decimal string — the ledger holds kobo.
        amount: input.amount.toMajorString(),
        currency: input.amount.currency,
        redirect_url: input.callbackUrl ?? this.config.FLUTTERWAVE_CALLBACK_URL,
        customer: { email: input.email },
        meta: input.metadata ?? {},
      },
    });

    return {
      authorizationUrl: response.data.link,
      providerReference: input.reference,
      raw: response,
    };
  }

  async createPayout(input: CreatePayoutInput): Promise<CreatePayoutResult> {
    const response = await this.http.request<{
      status: string;
      data: { id: number; reference: string; status: string };
    }>({
      method: 'POST',
      path: '/transfers',
      body: {
        account_bank: input.bankCode,
        account_number: input.accountNumber,
        amount: Number(input.amount.toMajorString()),
        currency: input.amount.currency,
        narration: input.narration,
        reference: input.reference,
        beneficiary_name: input.accountName,
      },
      // As with Paystack: an ambiguous payout is never retried automatically.
      retries: 0,
    });

    return {
      providerReference: String(response.data.id ?? response.data.reference),
      status: mapPayoutStatus(response.data.status),
      raw: response,
    };
  }

  /**
   * Flutterwave looks a charge up by *our* reference through a query parameter
   * rather than a path segment, and quotes the amount in major units — both
   * differences are absorbed here so the reconciler stays provider-agnostic.
   */
  async fetchCharge(reference: string): Promise<ProviderTransactionStatus> {
    const response = await this.http.request<{
      status?: string;
      data?: {
        status?: string;
        amount?: number | string;
        currency?: string;
        flw_ref?: string;
        id?: number | string;
        processor_response?: string;
      };
    }>({
      method: 'GET',
      path: `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      retries: 2,
    });

    return this.mapLookup(response);
  }

  async fetchPayout(reference: string): Promise<ProviderTransactionStatus> {
    const response = await this.http.request<{
      status?: string;
      data?: {
        status?: string;
        amount?: number | string;
        currency?: string;
        id?: number | string;
        complete_message?: string;
      };
    }>({
      method: 'GET',
      path: `/transfers?reference=${encodeURIComponent(reference)}`,
      retries: 2,
    });

    // The list endpoint answers with an array; a single match is the normal
    // case and anything else is treated as "not found" rather than guessed at.
    const raw: { status?: string; data?: unknown } = response;
    const first: unknown = Array.isArray(raw.data) ? raw.data[0] : raw.data;

    return this.mapLookup({
      status: raw.status,
      data: readObject(first),
    });
  }

  private mapLookup(response: {
    status?: string;
    data?: Record<string, unknown> | undefined;
  }): ProviderTransactionStatus {
    const data = response.data;

    if (!data || readString(data.status) === undefined) {
      return { found: false, status: 'UNKNOWN', raw: response };
    }

    const currency = readString(data.currency) ?? this.config.DEFAULT_CURRENCY;

    let amount: Money | undefined;
    const rawAmount =
      readString(data.amount) ??
      (typeof data.amount === 'number' ? String(data.amount) : undefined);

    if (rawAmount !== undefined) {
      try {
        amount = Money.fromMajorString(rawAmount, currency);
      } catch (error) {
        this.logger.warn(
          `Could not parse Flutterwave amount "${rawAmount}": ${describe(error)}`,
        );
      }
    }

    return {
      found: true,
      status: mapLookupStatus(readString(data.status) ?? ''),
      providerReference: readString(data.flw_ref) ?? readString(data.id),
      amount,
      currency,
      failureReason:
        readString(data.processor_response) ?? readString(data.complete_message),
      raw: response,
    };
  }

  verifySignature(_rawBody: Buffer, headers: Record<string, unknown>): boolean {
    const provided = headerValue(headers, 'verif-hash');
    if (!provided) return false;

    const expected = this.config.FLUTTERWAVE_WEBHOOK_HASH;
    if (!expected) {
      this.logger.error(
        'FLUTTERWAVE_WEBHOOK_HASH is not configured; refusing to accept webhooks',
      );
      return false;
    }

    return constantTimeEquals(expected, provided);
  }

  parseWebhook(payload: Record<string, unknown>): NormalizedWebhookEvent {
    const eventType =
      readString(payload.event) ?? readString(payload['event.type']) ?? 'unknown';
    const data = readObject(payload.data);
    const currency = readString(data.currency) ?? this.config.DEFAULT_CURRENCY;

    // Flutterwave quotes *major* units as a decimal ("7500.00"), unlike
    // Paystack's kobo. `fromMajorString` refuses excess precision rather than
    // rounding it into someone's balance.
    let amount: Money | undefined;
    const rawAmount = readString(data.amount);
    if (rawAmount !== undefined) {
      try {
        amount = Money.fromMajorString(rawAmount, currency);
      } catch (error) {
        // A malformed amount must not abort ingestion — the event is still
        // recorded, and the handler falls back to our own stored figure.
        this.logger.warn(
          `Could not parse Flutterwave amount "${rawAmount}": ${describe(error)}`,
        );
      }
    }

    return {
      provider: this.name,
      eventId: buildEventId(eventType, data, payload),
      eventType,
      kind: mapEventKind(eventType, data),
      reference: readString(data.tx_ref) ?? readString(data.reference),
      providerReference: readString(data.flw_ref) ?? readString(data.id),
      amount,
      currency,
      failureReason:
        readString(data.complete_message) ?? readString(data.narration),
      raw: payload,
    };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * Flutterwave reuses one event name for both outcomes and puts the result in
 * `data.status`, so the status has to be read to classify the event at all.
 */
function mapEventKind(
  eventType: string,
  data: Record<string, unknown>,
): WebhookEventKind {
  const status = (readString(data.status) ?? '').toUpperCase();

  switch (eventType) {
    case 'charge.completed':
      return status === 'SUCCESSFUL' ? 'CHARGE_SUCCEEDED' : 'CHARGE_FAILED';
    case 'transfer.completed':
      if (status === 'SUCCESSFUL') return 'PAYOUT_SUCCEEDED';
      return status === 'REVERSED' ? 'PAYOUT_REVERSED' : 'PAYOUT_FAILED';
    default:
      return 'UNKNOWN';
  }
}

function mapLookupStatus(status: string): ProviderTransactionStatus['status'] {
  switch (String(status).toUpperCase()) {
    case 'SUCCESSFUL':
    case 'SUCCESS':
      return 'SUCCEEDED';
    case 'FAILED':
    case 'REVERSED':
      return 'FAILED';
    case 'PENDING':
    case 'NEW':
      return 'PENDING';
    default:
      return 'UNKNOWN';
  }
}

function mapPayoutStatus(status: string): CreatePayoutResult['status'] {
  switch (String(status).toUpperCase()) {
    case 'SUCCESSFUL':
      return 'SUCCEEDED';
    case 'FAILED':
      return 'FAILED';
    default:
      return 'PENDING';
  }
}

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
