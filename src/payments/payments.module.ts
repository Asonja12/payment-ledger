import { Module } from '@nestjs/common';

import { FlutterwaveProvider } from './flutterwave.provider';
import { PaymentProviderRegistry } from './payment-provider.registry';
import { PaystackProvider } from './paystack.provider';

@Module({
  providers: [PaystackProvider, FlutterwaveProvider, PaymentProviderRegistry],
  exports: [PaymentProviderRegistry],
})
export class PaymentsModule {}
