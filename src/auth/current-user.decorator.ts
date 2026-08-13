import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import type { AuthenticatedUser } from './jwt-auth.guard';

/**
 * Injects the authenticated user, which `JwtAuthGuard` has already attached.
 * Reaching a handler without one means the guard did not run, so this throws
 * rather than handing back `undefined` for a controller to dereference.
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedUser => {
    const request = ctx.switchToHttp().getRequest<Request>();
    if (!request.user) {
      throw new Error(
        'CurrentUser used on a route that is not behind JwtAuthGuard',
      );
    }
    return request.user;
  },
);
