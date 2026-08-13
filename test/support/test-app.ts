import { createHmac } from 'node:crypto';

import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { AppModule } from '../../src/app.module';
import { Money } from '../../src/common/money';
import { APP_CONFIG, type AppConfig } from '../../src/config/app-config';
import { DatabaseService } from '../../src/database/database.service';
import { LedgerService } from '../../src/ledger/ledger.service';
import { SystemAccount } from '../../src/ledger/ledger.types';
import { FlutterwaveProvider } from '../../src/payments/flutterwave.provider';
import { PaystackProvider } from '../../src/payments/paystack.provider';
import { FakeFlutterwaveProvider, FakePaystackProvider } from './fake-providers';

export const TEST_PAYSTACK_SECRET = 'sk_test_integration_secret_key_value';
export const TEST_FLUTTERWAVE_HASH = 'flw-test-webhook-secret-hash';

export interface TestUser {
  id: string;
  email: string;
  walletId: string;
  token: string;
}

export interface TestContext {
  app: INestApplication;
  http: () => request.Agent;
  db: DatabaseService;
  ledger: LedgerService;
  paystack: FakePaystackProvider;
  flutterwave: FakeFlutterwaveProvider;
  close: () => Promise<void>;
}

/**
 * Boots the whole application against an in-memory PGlite database.
 *
 * This is a real Nest application — real guards, real pipes, real exception
 * filter, real SQL, real triggers. The only substitutions are the two provider
 * methods that would otherwise make outbound HTTP calls. Everything the tests
 * assert about the ledger is therefore an assertion about production code.
 */
export async function createTestApp(
  env: Partial<Record<string, string>> = {},
): Promise<TestContext> {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DB_DRIVER: 'pglite',
    PGLITE_DATA_DIR: '', // in-memory: each suite gets a pristine database
    RUN_MIGRATIONS_ON_BOOT: 'true',
    JWT_SECRET: 'test-jwt-secret-that-is-definitely-long-enough',
    JWT_EXPIRES_IN: '1h',
    DEFAULT_CURRENCY: 'NGN',
    PAYMENT_PROVIDER: 'paystack',
    PAYSTACK_SECRET_KEY: TEST_PAYSTACK_SECRET,
    FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-integration',
    FLUTTERWAVE_WEBHOOK_HASH: TEST_FLUTTERWAVE_HASH,
    TRANSFER_FEE_BPS: '0',
    TRANSFER_FEE_FLAT: '0',
    WITHDRAWAL_FEE_FLAT: '2500',
    MIN_WITHDRAWAL_AMOUNT: '10000',
    // Rate limiting would otherwise trip the concurrency suites.
    THROTTLE_LIMIT: '100000',
    THROTTLE_WEBHOOK_LIMIT: '100000',
    // The background workers are driven explicitly by the tests that care
    // about them. Leaving them on a timer would make every other suite
    // non-deterministic — a reconciliation sweep firing mid-assertion is
    // exactly the kind of flake that gets a suite disabled.
    WEBHOOK_RETRY_ENABLED: 'false',
    RECONCILIATION_ENABLED: 'false',
    ...env,
  });

  // PGLITE_DATA_DIR='' must mean "in-memory", not a directory named "".
  if (!process.env.PGLITE_DATA_DIR) delete process.env.PGLITE_DATA_DIR;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PaystackProvider)
    .useFactory({
      factory: (config: AppConfig) => new FakePaystackProvider(config),
      inject: [APP_CONFIG],
    })
    .overrideProvider(FlutterwaveProvider)
    .useFactory({
      factory: (config: AppConfig) => new FakeFlutterwaveProvider(config),
      inject: [APP_CONFIG],
    })
    .compile();

  const app = moduleRef.createNestApplication({ rawBody: true });

  // Only the pipe is applied here: the exception filter and response envelope
  // are already registered inside AppModule via APP_FILTER / APP_INTERCEPTOR,
  // and adding them again would wrap every response twice.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.init();

  const db = app.get(DatabaseService);

  return {
    app,
    http: () => request(app.getHttpServer() as App),
    db,
    ledger: app.get(LedgerService),
    // Registered under the real class token, but overridden with the fake.
    paystack: app.get<FakePaystackProvider>(PaystackProvider),
    flutterwave: app.get<FakeFlutterwaveProvider>(FlutterwaveProvider),
    close: async () => {
      await app.close();
    },
  };
}

let userCounter = 0;

/** Registers a user and returns their token and wallet. */
export async function registerUser(
  ctx: TestContext,
  overrides: { email?: string; password?: string; fullName?: string } = {},
): Promise<TestUser> {
  userCounter += 1;
  const email = overrides.email ?? `user${userCounter}-${Date.now()}@example.com`;

  const response = await ctx
    .http()
    .post('/v1/auth/register')
    .send({
      email,
      password: overrides.password ?? 'correct-horse-battery-1',
      fullName: overrides.fullName ?? `Test User ${userCounter}`,
    })
    .expect(201);

  const data = response.body.data;

  return {
    id: data.user.id,
    email: data.user.email,
    walletId: data.wallet.id,
    token: data.accessToken,
  };
}

/**
 * Puts money in a wallet without going through a provider.
 *
 * Posted as a proper balanced entry against the opening-balances equity
 * account, so the trial balance still reconciles — a test fixture that cheated
 * by writing a balance directly would invalidate every assertion built on top
 * of it.
 */
export async function creditWallet(
  ctx: TestContext,
  walletId: string,
  minorUnits: number,
  currency = 'NGN',
): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ account_id: string }>(
      'SELECT account_id FROM wallets WHERE id = $1',
      [walletId],
    );
    const { rows: equity } = await tx.query<{ id: string }>(
      'SELECT id FROM accounts WHERE code = $1',
      [SystemAccount.openingBalances(currency)],
    );

    await ctx.ledger.postEntry(tx, {
      reference: `SEED_${walletId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: 'ADJUSTMENT',
      currency,
      narration: 'Test opening balance',
      lines: [
        {
          accountId: equity[0].id,
          direction: 'DEBIT',
          amount: Money.of(minorUnits, currency),
        },
        {
          accountId: rows[0].account_id,
          direction: 'CREDIT',
          amount: Money.of(minorUnits, currency),
        },
      ],
    });
  });
}

export async function walletBalance(
  ctx: TestContext,
  walletId: string,
): Promise<number> {
  const { rows } = await ctx.db.query<{ balance: string }>(
    `SELECT b.balance
       FROM wallets w
       JOIN account_balances b ON b.account_id = w.account_id
      WHERE w.id = $1`,
    [walletId],
  );
  return Number(rows[0].balance);
}

export async function accountBalance(
  ctx: TestContext,
  code: string,
): Promise<number> {
  const { rows } = await ctx.db.query<{ balance: string }>(
    `SELECT b.balance
       FROM accounts a
       JOIN account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(rows[0].balance);
}

/**
 * The assertion that matters most, run at the end of every money-moving test:
 * total debits equal total credits, and no stored balance has drifted from the
 * journal that produced it.
 */
export async function assertLedgerIsSound(ctx: TestContext): Promise<void> {
  const { rows: totals } = await ctx.db.query<{
    debits: string;
    credits: string;
  }>(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'DEBIT'), 0)  AS debits,
            COALESCE(SUM(amount) FILTER (WHERE direction = 'CREDIT'), 0) AS credits
       FROM ledger_lines`,
  );

  if (totals[0].debits !== totals[0].credits) {
    throw new Error(
      `Ledger does not balance: debits=${totals[0].debits} credits=${totals[0].credits}`,
    );
  }

  const drift = await ctx.ledger.detectDrift(ctx.db.executor);
  if (drift.length > 0) {
    throw new Error(
      `Balances drifted from the journal: ${JSON.stringify(drift)}`,
    );
  }
}

/**
 * Grants a user the admin role.
 *
 * Done in SQL because there is deliberately no API that can do it: an endpoint
 * that promotes an account to administrator is a privilege-escalation hole no
 * matter how well it is guarded.
 */
export async function makeAdmin(
  ctx: TestContext,
  userId: string,
): Promise<void> {
  await ctx.db.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [userId]);
}

/**
 * Brings a webhook's backoff forward so the retry worker will pick it up now.
 *
 * The alternative is a test that waits a real minute for the first retry. This
 * moves the clock rather than faking it — the row is left in exactly the state
 * it would be in once the backoff had genuinely elapsed.
 */
export async function expireWebhookBackoff(
  ctx: TestContext,
  eventId: string,
): Promise<void> {
  await ctx.db.query(
    `UPDATE webhook_events
        SET next_attempt_at = now() - interval '1 second'
      WHERE event_id = $1 AND status = 'FAILED'`,
    [eventId],
  );
}

/** Reads the audit rows recorded against one entity, newest first. */
export async function auditTrail(
  ctx: TestContext,
  entityType: string,
  entityId: string,
): Promise<
  Array<{
    event: string;
    actor_type: string;
    actor_id: string | null;
    action: string;
    request_id: string | null;
    entry_reference: string | null;
    metadata: Record<string, unknown>;
  }>
> {
  const { rows } = await ctx.db.query<{
    event: string;
    actor_type: string;
    actor_id: string | null;
    action: string;
    request_id: string | null;
    entry_reference: string | null;
    metadata: Record<string, unknown>;
  }>(
    `SELECT event, actor_type, actor_id, action, request_id, entry_reference, metadata
       FROM audit_events
      WHERE entity_type = $1 AND entity_id = $2
      ORDER BY created_at DESC, id DESC`,
    [entityType, entityId],
  );
  return rows;
}

/** Signs a Paystack webhook exactly as Paystack does. */
export function paystackSignature(
  rawBody: string,
  secret = TEST_PAYSTACK_SECRET,
): string {
  return createHmac('sha512', secret).update(rawBody).digest('hex');
}
