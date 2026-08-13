import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

import { RAW_RESPONSE_KEY } from '../decorators/raw-response.decorator';

export interface SuccessEnvelope<T> {
  success: true;
  data: T;
}

/**
 * Wraps successful responses as `{ success: true, data }` so clients can branch
 * on one field regardless of endpoint, matching the error envelope.
 *
 * Handlers marked `@RawResponse()` are passed through untouched — the provider
 * webhook receivers, which must answer in the provider's expected shape.
 */
@Injectable()
export class ResponseEnvelopeInterceptor<T>
  implements NestInterceptor<T, SuccessEnvelope<T> | T>
{
  constructor(private readonly reflector: Reflector) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<SuccessEnvelope<T> | T> {
    const raw = this.reflector.getAllAndOverride<boolean>(RAW_RESPONSE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (raw) return next.handle();

    return next.handle().pipe(map((data) => ({ success: true as const, data })));
  }
}
