import {
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';

import { ValidationException } from '../common/exceptions';

const MIN_LENGTH = 8;
const MAX_LENGTH = 255;

/**
 * Extracts and validates the `Idempotency-Key` request header.
 *
 * Required, not optional. Making the client supply a key is what lets this API
 * promise at-most-once execution for a transfer; an endpoint that silently
 * accepts requests without one cannot make that promise, and the caller
 * discovers the difference only after a duplicate payment.
 */
export const IdempotencyKey = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest<Request>();
    const key = request.header('idempotency-key')?.trim();

    if (!key) {
      throw new ValidationException(
        'The Idempotency-Key header is required for this endpoint',
        { header: 'Idempotency-Key', hint: 'Use a UUID v4 per logical request' },
      );
    }

    if (key.length < MIN_LENGTH || key.length > MAX_LENGTH) {
      throw new ValidationException(
        `Idempotency-Key must be between ${MIN_LENGTH} and ${MAX_LENGTH} characters`,
      );
    }

    return key;
  },
);
