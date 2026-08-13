import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { compare, hash } from 'bcryptjs';

import { AuditService } from '../audit/audit.service';
import {
  EmailAlreadyRegisteredException,
  InvalidCredentialsException,
} from '../common/exceptions';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { SqlState, isSqlState } from '../database/sql-executor';
import { UsersRepository, type UserRecord } from '../users/users.repository';
import { WalletsService } from '../wallets/wallets.service';

/**
 * bcrypt cost. 12 is the usual production floor for a financial application —
 * roughly 250ms per hash on commodity hardware, which is the point: it is
 * deliberately slow enough to make offline cracking of a leaked table
 * expensive.
 */
const BCRYPT_ROUNDS = 12;

export interface AuthResult {
  user: UserRecord;
  wallet: { id: string; currency: string };
  accessToken: string;
  expiresIn: string;
}

export interface JwtPayload {
  sub: string;
  email: string;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
    private readonly wallets: WalletsService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Registration and wallet provisioning share one transaction. A user who
   * exists but has no wallet is a broken state that every later code path would
   * have to defend against, so it is made unreachable instead.
   */
  async register(input: {
    email: string;
    password: string;
    fullName: string;
  }): Promise<AuthResult> {
    const passwordHash = await hash(input.password, BCRYPT_ROUNDS);

    const { user, wallet } = await this.db.transaction(async (tx) => {
      let created: UserRecord;
      try {
        created = await this.users.create(tx, {
          email: input.email.trim(),
          passwordHash,
          fullName: input.fullName.trim(),
        });
      } catch (error) {
        if (isSqlState(error, SqlState.UNIQUE_VIOLATION)) {
          throw new EmailAlreadyRegisteredException(input.email);
        }
        throw error;
      }

      const provisioned = await this.wallets.provision(tx, created.id);

      await this.audit.record(tx, {
        event: 'user.registered',
        actorType: 'USER',
        actorId: created.id,
        entityType: 'user',
        entityId: created.id,
        action: 'CREATE',
        metadata: { email: created.email, walletId: provisioned.id },
      });

      await this.audit.record(tx, {
        event: 'wallet.created',
        actorType: 'USER',
        actorId: created.id,
        entityType: 'wallet',
        entityId: provisioned.id,
        action: 'CREATE',
        metadata: { currency: provisioned.currency, userId: created.id },
      });

      return { user: created, wallet: provisioned };
    });

    return {
      user,
      wallet: { id: wallet.id, currency: wallet.currency },
      accessToken: await this.signToken(user),
      expiresIn: this.config.JWT_EXPIRES_IN,
    };
  }

  async login(input: { email: string; password: string }): Promise<AuthResult> {
    const user = await this.users.findByEmail(this.db.executor, input.email);

    /**
     * A wrong email and a wrong password must be indistinguishable to the
     * caller, and must take the same time. Hashing against a dummy value when
     * the user does not exist keeps the timing flat, so the endpoint cannot be
     * used to enumerate registered addresses.
     */
    if (!user) {
      await compare(input.password, DUMMY_HASH);
      /**
       * Recorded against the *submitted* email rather than a user id, because
       * there is no user. Credential-stuffing shows up here as a burst of
       * `user.login.failed` rows from one address, which is the pattern worth
       * being able to query for. The password is never touched.
       */
      await this.audit.recordDetached({
        event: 'user.login.failed',
        actorType: 'ANONYMOUS',
        entityType: 'email',
        entityId: input.email.trim().toLowerCase().slice(0, 320),
        action: 'REJECT',
        metadata: { reason: 'NO_SUCH_USER' },
      });
      throw new InvalidCredentialsException();
    }

    const passwordMatches = await compare(input.password, user.passwordHash);
    if (!passwordMatches || user.status !== 'ACTIVE') {
      await this.audit.recordDetached({
        event: 'user.login.failed',
        actorType: 'ANONYMOUS',
        entityType: 'user',
        entityId: user.id,
        action: 'REJECT',
        metadata: {
          reason: passwordMatches ? 'ACCOUNT_NOT_ACTIVE' : 'BAD_PASSWORD',
        },
      });
      throw new InvalidCredentialsException();
    }

    await this.audit.recordDetached({
      event: 'user.login.succeeded',
      actorType: 'USER',
      actorId: user.id,
      entityType: 'user',
      entityId: user.id,
      action: 'EXECUTE',
    });

    const wallet = await this.wallets.getForUser(user.id);

    return {
      // Rebuilt field by field rather than spread, so the password hash cannot
      // ride along into a response by accident.
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        status: user.status,
        role: user.role,
        createdAt: user.createdAt,
      },
      wallet: { id: wallet.id, currency: wallet.currency },
      accessToken: await this.signToken(user),
      expiresIn: this.config.JWT_EXPIRES_IN,
    };
  }

  private signToken(user: Pick<UserRecord, 'id' | 'email'>): Promise<string> {
    const payload: JwtPayload = { sub: user.id, email: user.email };
    return this.jwt.signAsync(payload);
  }
}

/** A real bcrypt hash of a value nobody knows, used only for timing parity. */
const DUMMY_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKcEeO0lNXfSZ0Tr2vAiwZ0nLcnLPnHb0PZ.C';
