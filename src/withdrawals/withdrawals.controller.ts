import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard';
import { NotFoundException } from '../common/exceptions';
import { IdempotencyKey } from '../idempotency/idempotency-key.decorator';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { WithdrawDto } from './withdrawals.dto';
import { WithdrawalsService } from './withdrawals.service';

@ApiTags('withdrawals')
@ApiBearerAuth()
@Controller('v1/withdrawals')
export class WithdrawalsController {
  constructor(
    private readonly withdrawals: WithdrawalsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Withdraw from a wallet to a bank account',
    description:
      'Debits the wallet immediately (amount + fee) into a payouts-in-flight account, then instructs the provider. The final settlement or reversal is posted when the provider’s webhook arrives, so the response is 202 Accepted rather than a completion.',
  })
  @ApiResponse({ status: 202, description: 'Reserved and sent to the provider' })
  @ApiResponse({ status: 422, description: 'Insufficient funds' })
  async withdraw(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: WithdrawDto,
    @IdempotencyKey() idempotencyKey: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const outcome = await this.idempotency.execute(
      {
        userId: user.id,
        scope: 'withdrawals',
        key: idempotencyKey,
        requestBody: dto,
        successStatus: HttpStatus.ACCEPTED,
      },
      async () => {
        const result = await this.withdrawals.initiate(user.id, dto);
        return {
          reference: result.reference,
          status: result.status,
          amount: result.amount.toJSON(),
          fee: result.fee.toJSON(),
          totalDebited: result.totalDebited.toJSON(),
          balanceAfter: result.balanceAfter.toJSON(),
          recipient: result.recipient,
        };
      },
    );

    response.setHeader('Idempotent-Replayed', String(outcome.replayed));
    response.status(outcome.status);
    return outcome.body;
  }

  @Get(':reference')
  @ApiOperation({ summary: 'Status of a withdrawal' })
  async status(
    @CurrentUser() _user: AuthenticatedUser,
    @Param('reference') reference: string,
  ) {
    const payout = await this.withdrawals.findByReference(reference);
    if (!payout) throw new NotFoundException(`No withdrawal "${reference}"`);

    return {
      reference: payout.reference,
      status: payout.status,
      provider: payout.provider,
      amount: payout.amount.toJSON(),
      fee: payout.fee.toJSON(),
      totalDebited: payout.totalDebited.toJSON(),
      failureReason: payout.failureReason,
    };
  }
}
