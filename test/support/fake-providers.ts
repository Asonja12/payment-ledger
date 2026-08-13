import { Injectable } from '@nestjs/common';

import { ProviderException } from '../../src/common/exceptions';
import { FlutterwaveProvider } from '../../src/payments/flutterwave.provider';
import { PaystackProvider } from '../../src/payments/paystack.provider';
import type {
  CreatePayoutInput,
  CreatePayoutResult,
  InitializeChargeInput,
  InitializeChargeResult,
  ProviderTransactionStatus,
} from '../../src/payments/payment-provider.interface';

/**
 * A scripted answer for a reconciliation lookup.
 *
 * Reconciliation only ever asks the provider questions, so the fakes model it as
 * a lookup table: whatever the test says the provider believes, keyed by
 * reference. An unscripted reference answers `found: false`, which is the
 * genuine "we have never heard of this" case and a distinct outcome from
 * "we tried and it failed".
 */
export class LookupTable {
  private readonly answers = new Map<string, ProviderTransactionStatus>();

  /** How many times each reference was looked up, to assert on call volume. */
  readonly calls: string[] = [];

  set(reference: string, answer: Partial<ProviderTransactionStatus>): void {
    this.answers.set(reference, {
      found: true,
      status: 'SUCCEEDED',
      raw: {},
      ...answer,
    });
  }

  lookup(reference: string): ProviderTransactionStatus {
    this.calls.push(reference);
    return (
      this.answers.get(reference) ?? {
        found: false,
        status: 'UNKNOWN',
        raw: {},
      }
    );
  }

  reset(): void {
    this.answers.clear();
    this.calls.length = 0;
  }
}

/**
 * Test doubles that stub only the two methods which make network calls.
 *
 * Signature verification and webhook parsing are inherited from the real
 * adapters, unmodified — those are the parts worth testing, and a fake that
 * reimplemented them would prove nothing about production behaviour.
 */

export type PayoutBehaviour = 'pending' | 'immediate-failure' | 'throw';

interface RecordedCall<T> {
  input: T;
}

@Injectable()
export class FakePaystackProvider extends PaystackProvider {
  payoutBehaviour: PayoutBehaviour = 'pending';
  chargeBehaviour: 'ok' | 'throw' = 'ok';

  readonly charges: RecordedCall<InitializeChargeInput>[] = [];
  readonly payouts: RecordedCall<CreatePayoutInput>[] = [];

  readonly chargeLookups = new LookupTable();
  readonly payoutLookups = new LookupTable();

  override async fetchCharge(
    reference: string,
  ): Promise<ProviderTransactionStatus> {
    return this.chargeLookups.lookup(reference);
  }

  override async fetchPayout(
    reference: string,
  ): Promise<ProviderTransactionStatus> {
    return this.payoutLookups.lookup(reference);
  }

  override async initializeCharge(
    input: InitializeChargeInput,
  ): Promise<InitializeChargeResult> {
    this.charges.push({ input });

    if (this.chargeBehaviour === 'throw') {
      throw new ProviderException('Paystack', 'checkout unavailable');
    }

    return {
      authorizationUrl: `https://checkout.paystack.test/${input.reference}`,
      providerReference: input.reference,
      raw: { status: true },
    };
  }

  override async createPayout(
    input: CreatePayoutInput,
  ): Promise<CreatePayoutResult> {
    this.payouts.push({ input });

    if (this.payoutBehaviour === 'throw') {
      throw new ProviderException('Paystack', 'transfer endpoint unavailable');
    }

    return {
      providerReference: `TRF_${input.reference}`,
      status: this.payoutBehaviour === 'immediate-failure' ? 'FAILED' : 'PENDING',
      raw: {},
    };
  }

  reset(): void {
    this.payoutBehaviour = 'pending';
    this.chargeBehaviour = 'ok';
    this.charges.length = 0;
    this.payouts.length = 0;
    this.chargeLookups.reset();
    this.payoutLookups.reset();
  }
}

@Injectable()
export class FakeFlutterwaveProvider extends FlutterwaveProvider {
  payoutBehaviour: PayoutBehaviour = 'pending';

  readonly charges: RecordedCall<InitializeChargeInput>[] = [];
  readonly payouts: RecordedCall<CreatePayoutInput>[] = [];

  override async initializeCharge(
    input: InitializeChargeInput,
  ): Promise<InitializeChargeResult> {
    this.charges.push({ input });
    return {
      authorizationUrl: `https://checkout.flutterwave.test/${input.reference}`,
      providerReference: input.reference,
      raw: { status: 'success' },
    };
  }

  override async createPayout(
    input: CreatePayoutInput,
  ): Promise<CreatePayoutResult> {
    this.payouts.push({ input });

    if (this.payoutBehaviour === 'throw') {
      throw new ProviderException('Flutterwave', 'transfer endpoint unavailable');
    }

    return {
      providerReference: `FLW_${input.reference}`,
      status: this.payoutBehaviour === 'immediate-failure' ? 'FAILED' : 'PENDING',
      raw: {},
    };
  }

  reset(): void {
    this.payoutBehaviour = 'pending';
    this.charges.length = 0;
    this.payouts.length = 0;
  }
}
