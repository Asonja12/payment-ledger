import { Module } from '@nestjs/common';

import { AccountsRepository } from './accounts.repository';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';

@Module({
  controllers: [LedgerController],
  providers: [AccountsRepository, LedgerService],
  exports: [AccountsRepository, LedgerService],
})
export class LedgerModule {}
