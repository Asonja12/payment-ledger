import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';

import { Public } from '../auth/public.decorator';
import { RawResponse } from '../common/decorators/raw-response.decorator';
import { ValidationException } from '../common/exceptions';
import { PaymentProviderRegistry } from '../payments/payment-provider.registry';
import { WebhooksService } from './webhooks.service';

@ApiTags('webhooks')
@Controller('v1/webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly providers: PaymentProviderRegistry,
  ) {}

  /**
   * Public by design: providers cannot present a bearer token. The signature
   * check *is* the authentication, which is why it runs before anything else
   * touches the payload.
   */
  @Public()
  @RawResponse()
  /**
   * Skips the per-user default limit and falls under the far higher `webhook`
   * throttler instead. Sharing the user limit means a burst of legitimate
   * callbacks is answered 429, the provider reads that as a delivery failure,
   * and settlement is delayed by the very defence meant to protect it — while
   * leaving the endpoint entirely unthrottled would make it a free amplifier
   * for anyone who wants to make us do signature verification all day.
   */
  @SkipThrottle({ default: true })
  @Post(':provider')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'provider', enum: ['paystack', 'flutterwave'] })
  @ApiOperation({
    summary: 'Receive a provider webhook',
    description:
      'Verifies the signature against the raw request body, records the event, deduplicates redeliveries on (provider, event_id), and posts the resulting ledger entries in one transaction. Returns 200 on success or duplicate; a non-2xx tells the provider to retry.',
  })
  async receive(
    @Param('provider') providerParam: string,
    @Req() request: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string>,
  ) {
    const provider = providerParam.toLowerCase();
    if (!this.providers.has(provider)) {
      throw new ValidationException(`Unknown webhook provider "${providerParam}"`);
    }

    /**
     * `request.rawBody` is populated by `rawBody: true` in main.ts. The parsed
     * body is unusable for verification: JSON.parse followed by JSON.stringify
     * does not reproduce the original bytes, so the HMAC would never match.
     */
    const rawBody = request.rawBody;
    if (!rawBody) {
      throw new ValidationException(
        'Raw request body unavailable; webhook signatures cannot be verified',
      );
    }

    const result = await this.webhooks.handle(provider, rawBody, headers);

    // Providers only care about the status code, but an explicit body makes
    // dashboard delivery logs readable during an integration.
    return {
      received: true,
      outcome: result.outcome,
      eventId: result.eventId,
    };
  }
}
