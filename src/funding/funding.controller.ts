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
import { FundWalletDto } from './funding.dto';
import { FundingService } from './funding.service';

@ApiTags('funding')
@ApiBearerAuth()
@Controller('v1/funding')
export class FundingController {
  constructor(
    private readonly funding: FundingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Start funding a wallet',
    description:
      'Creates a payment intent and returns the provider checkout URL. No money moves and no ledger entry is written here — the wallet is credited only when the provider confirms settlement over a verified webhook.',
  })
  @ApiResponse({ status: 201, description: 'Checkout initialised' })
  @ApiResponse({ status: 502, description: 'The provider rejected the request' })
  async fund(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: FundWalletDto,
    @IdempotencyKey() idempotencyKey: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const outcome = await this.idempotency.execute(
      {
        userId: user.id,
        scope: 'funding',
        key: idempotencyKey,
        requestBody: dto,
        successStatus: HttpStatus.CREATED,
      },
      async () => {
        const result = await this.funding.initiate(user.id, user.email, dto);
        return {
          reference: result.reference,
          provider: result.provider,
          amount: result.amount.toJSON(),
          authorizationUrl: result.authorizationUrl,
          status: result.status,
          note: 'Your wallet is credited once the provider confirms payment.',
        };
      },
    );

    response.setHeader('Idempotent-Replayed', String(outcome.replayed));
    response.status(outcome.status);
    return outcome.body;
  }

  @Get(':reference')
  @ApiOperation({ summary: 'Status of a funding attempt' })
  async status(
    @CurrentUser() _user: AuthenticatedUser,
    @Param('reference') reference: string,
  ) {
    const intent = await this.funding.findByReference(reference);
    if (!intent) throw new NotFoundException(`No funding intent "${reference}"`);

    return {
      reference: intent.reference,
      status: intent.status,
      provider: intent.provider,
      amount: intent.amount.toJSON(),
      walletId: intent.walletId,
      authorizationUrl: intent.authorizationUrl,
    };
  }
}
