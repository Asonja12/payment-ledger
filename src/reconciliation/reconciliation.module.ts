import { Module } from '@nestjs/common';

import { FundingModule } from '../funding/funding.module';
import { LedgerModule } from '../ledger/ledger.module';
import { PaymentsModule } from '../payments/payments.module';
import { WithdrawalsModule } from '../withdrawals/withdrawals.module';
import { DiscrepanciesRepository } from './discrepancies.repository';
import { ReconciliationService } from './reconciliation.service';
import { ReconciliationWorker } from './reconciliation.worker';

@Module({
  imports: [PaymentsModule, FundingModule, WithdrawalsModule, LedgerModule],
  providers: [
    ReconciliationService,
    DiscrepanciesRepository,
    ReconciliationWorker,
  ],
  exports: [ReconciliationService, DiscrepanciesRepository],
})
export class ReconciliationModule {}
