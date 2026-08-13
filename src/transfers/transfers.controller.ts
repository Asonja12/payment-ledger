import { Body, Controller, HttpCode, HttpStatus, Post, Res } from '@nestjs/common';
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
import { IdempotencyKey } from '../idempotency/idempotency-key.decorator';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { TransferDto } from './transfers.dto';
import { TransfersService } from './transfers.service';

@ApiTags('transfers')
@ApiBearerAuth()
@Controller('v1/transfers')
export class TransfersController {
  constructor(
    private readonly transfers: TransfersService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'A unique key per logical transfer, e.g. a UUID v4. Retrying with the same key returns the original result instead of moving money again.',
  })
  @ApiOperation({
    summary: 'Transfer between wallets',
    description:
      'Posts a single balanced journal entry: the sender is debited the amount plus fee, the recipient is credited the amount, and the fee is credited to platform revenue. There is no window in which the money exists in neither wallet.',
  })
  @ApiResponse({ status: 201, description: 'Transfer posted' })
  @ApiResponse({ status: 409, description: 'A request with this key is still running' })
  @ApiResponse({ status: 422, description: 'Insufficient funds, or key reused with a different body' })
  async transfer(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: TransferDto,
    @IdempotencyKey() idempotencyKey: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const outcome = await this.idempotency.execute(
      {
        userId: user.id,
        scope: 'transfers',
        key: idempotencyKey,
        requestBody: dto,
        successStatus: HttpStatus.CREATED,
      },
      async () => {
        const result = await this.transfers.transfer(user.id, dto);

        return {
          reference: result.reference,
          status: result.status,
          amount: result.amount.toJSON(),
          fee: result.fee.toJSON(),
          totalDebited: result.totalDebited.toJSON(),
          from: {
            walletId: result.from.walletId,
            balanceAfter: result.from.balanceAfter.toJSON(),
          },
          to: result.to,
          narration: result.narration,
          postedAt: result.postedAt,
        };
      },
    );

    // Tells the caller they hit the replay path rather than executing again.
    response.setHeader('Idempotent-Replayed', String(outcome.replayed));
    response.status(outcome.status);

    return outcome.body;
  }
}
