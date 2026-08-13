import { Inject, Injectable } from '@nestjs/common';

import { ValidationException } from '../common/exceptions';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { FlutterwaveProvider } from './flutterwave.provider';
import { PaystackProvider } from './paystack.provider';
import type { PaymentProvider, ProviderName } from './payment-provider.interface';

/**
 * Resolves a provider by name, and supplies the configured default.
 *
 * Both adapters stay registered regardless of which one is default: a webhook
 * for an older transaction can arrive long after the default was switched, and
 * it still needs to be verified and processed.
 */
@Injectable()
export class PaymentProviderRegistry {
  private readonly providers: Map<ProviderName, PaymentProvider>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    paystack: PaystackProvider,
    flutterwave: FlutterwaveProvider,
  ) {
    this.providers = new Map<ProviderName, PaymentProvider>([
      ['paystack', paystack],
      ['flutterwave', flutterwave],
    ]);
  }

  get default(): PaymentProvider {
    return this.get(this.config.PAYMENT_PROVIDER);
  }

  get defaultName(): ProviderName {
    return this.config.PAYMENT_PROVIDER;
  }

  get(name: ProviderName): PaymentProvider {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new ValidationException(`Unknown payment provider "${name}"`);
    }
    return provider;
  }

  has(name: string): name is ProviderName {
    return this.providers.has(name as ProviderName);
  }
}
