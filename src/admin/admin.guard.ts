import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';

import { AppException } from '../common/exceptions';
import { HttpStatus } from '@nestjs/common';
import { setContextUser } from '../common/request-context';
import { DatabaseService } from '../database/database.service';
import { UsersRepository } from '../users/users.repository';

/**
 * Admin authorisation, checked against the database rather than the token.
 *
 * The role is deliberately *not* a JWT claim. A claim is a snapshot: revoking
 * someone's admin rights would leave them fully privileged until their token
 * expired, and "we cannot lock out a compromised administrator for an hour" is
 * not an acceptable answer on a system that can freeze wallets and post
 * reversals. Reading the role costs one indexed lookup on a handful of
 * endpoints, which is a good trade for immediate revocation.
 *
 * Runs after `JwtAuthGuard`, so the caller is already authenticated here.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const userId = request.user?.id;

    if (!userId) {
      throw new AppException(
        'UNAUTHENTICATED',
        'Missing bearer token',
        HttpStatus.UNAUTHORIZED,
      );
    }

    const user = await this.users.findById(this.db.executor, userId);

    if (!user || user.role !== 'ADMIN' || user.status !== 'ACTIVE') {
      throw new AppException(
        'FORBIDDEN',
        'This operation requires an administrator',
        HttpStatus.FORBIDDEN,
      );
    }

    // Re-stamp the actor so every audit row written under this request is
    // attributed to an ADMIN rather than an ordinary USER.
    setContextUser(userId, 'ADMIN');
    return true;
  }
}
