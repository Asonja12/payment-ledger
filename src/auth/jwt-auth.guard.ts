import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { AppException } from '../common/exceptions';
import { setContextUser } from '../common/request-context';
import { HttpStatus } from '@nestjs/common';
import { IS_PUBLIC_KEY } from './public.decorator';
import type { JwtPayload } from './auth.service';

export interface AuthenticatedUser {
  id: string;
  email: string;
}

declare module 'express' {
  interface Request {
    user?: AuthenticatedUser;
  }
}

/**
 * Bearer-token guard applied globally, with endpoints opting out via @Public().
 *
 * Default-deny is the only safe direction: forgetting a decorator on a new
 * money-moving endpoint then fails closed with a 401 rather than silently
 * exposing it.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const token = extractBearerToken(request);

    if (!token) {
      throw new AppException(
        'UNAUTHENTICATED',
        'Missing bearer token',
        HttpStatus.UNAUTHORIZED,
      );
    }

    try {
      const payload = await this.jwt.verifyAsync<JwtPayload>(token);
      request.user = { id: payload.sub, email: payload.email };

      // Attach the caller to the ambient context so audit rows and log lines
      // written deeper in the stack carry an actor without every service having
      // to be handed one.
      setContextUser(payload.sub, 'USER');
      return true;
    } catch {
      throw new AppException(
        'UNAUTHENTICATED',
        'Invalid or expired token',
        HttpStatus.UNAUTHORIZED,
      );
    }
  }
}

function extractBearerToken(request: Request): string | undefined {
  const header = request.header('authorization');
  if (!header) return undefined;

  const [scheme, value] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : undefined;
}
