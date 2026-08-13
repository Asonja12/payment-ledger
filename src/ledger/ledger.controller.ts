import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { NotFoundException } from '../common/exceptions';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { Inject } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { AccountsRepository } from './accounts.repository';
import { LedgerService } from './ledger.service';

@ApiTags('ledger')
@ApiBearerAuth()
@Controller('v1/ledger')
export class LedgerController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
    private readonly accounts: AccountsRepository,
  ) {}

  @Get('trial-balance')
  @ApiOperation({
    summary: 'Trial balance across every account',
    description:
      'The accounting proof that the ledger is internally consistent: total debits must equal total credits. `balanced: false` means the ledger is corrupt and the service should stop accepting money.',
  })
  @ApiQuery({ name: 'currency', required: false, example: 'NGN' })
  async trialBalance(@Query('currency') currency?: string) {
    const code = (currency ?? this.config.DEFAULT_CURRENCY).toUpperCase();
    const balance = await this.ledger.trialBalance(this.db.executor, code);

    return {
      currency: balance.currency,
      balanced: balance.balanced,
      totals: {
        debits: balance.totalDebits.toJSON(),
        credits: balance.totalCredits.toJSON(),
      },
      accounts: balance.rows.map((row) => ({
        code: row.code,
        name: row.name,
        type: row.type,
        debit: row.debitBalance.toJSON(),
        credit: row.creditBalance.toJSON(),
      })),
      generatedAt: balance.generatedAt,
    };
  }

  @Get('integrity')
  @ApiOperation({
    summary: 'Recompute every balance from the journal and report drift',
    description:
      'Replays `ledger_lines` and compares the result against the maintained `account_balances`. An empty `drift` array is the system proving it has not diverged. Intended for a scheduled reconciliation job as much as for humans.',
  })
  async integrity(@Query('currency') currency?: string) {
    const code = (currency ?? this.config.DEFAULT_CURRENCY).toUpperCase();
    const [drift, trialBalance] = await Promise.all([
      this.ledger.detectDrift(this.db.executor),
      this.ledger.trialBalance(this.db.executor, code),
    ]);

    return {
      healthy: drift.length === 0 && trialBalance.balanced,
      trialBalanceBalanced: trialBalance.balanced,
      drift,
      checkedAt: new Date().toISOString(),
    };
  }

  @Get('entries/:reference')
  @ApiOperation({
    summary: 'A journal entry and all of its legs',
    description:
      'The full double-entry view of one financial event — every debit and credit it produced, with the balance each account held afterwards.',
  })
  async entry(@Param('reference') reference: string) {
    const entry = await this.ledger.findEntryByReference(
      this.db.executor,
      reference,
    );

    if (!entry) {
      throw new NotFoundException(`No ledger entry with reference "${reference}"`);
    }

    return {
      id: entry.id,
      reference: entry.reference,
      kind: entry.kind,
      currency: entry.currency,
      narration: entry.narration,
      metadata: entry.metadata,
      postedAt: entry.postedAt,
      lines: entry.lines.map((line) => ({
        sequence: line.sequence,
        account: line.accountCode,
        direction: line.direction,
        amount: line.amount.toJSON(),
        balanceAfter: line.balanceAfter.toJSON(),
        narration: line.narration,
      })),
    };
  }

  @Get('accounts/:code/balance')
  @ApiOperation({ summary: 'Balance of a single account, by its code' })
  async accountBalance(@Param('code') code: string) {
    const balance = await this.accounts.getBalanceByCode(this.db.executor, code);
    if (!balance) throw new NotFoundException(`No account with code "${code}"`);

    return {
      accountId: balance.accountId,
      code: balance.code,
      balance: balance.balance.toJSON(),
      totalDebits: balance.totalDebits.toJSON(),
      totalCredits: balance.totalCredits.toJSON(),
      version: balance.version,
      updatedAt: balance.updatedAt,
    };
  }
}
