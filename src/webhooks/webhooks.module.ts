import { Module } from '@nestjs/common';

import { FundingModule } from '../funding/funding.module';
import { PaymentsModule } from '../payments/payments.module';
import { WithdrawalsModule } from '../withdrawals/withdrawals.module';
import { WebhookEventsRepository } from './webhook-events.repository';
import { WebhookRetryWorker } from './webhook-retry.worker';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [PaymentsModule, FundingModule, WithdrawalsModule],
  controllers: [WebhooksController],
  providers: [WebhooksService, WebhookEventsRepository, WebhookRetryWorker],
  exports: [WebhooksService, WebhookEventsRepository],
})
export class WebhooksModule {}
