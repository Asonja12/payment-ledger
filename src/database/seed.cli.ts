/* eslint-disable no-console */
import 'dotenv/config';

import { NestFactory } from '@nestjs/core';

import { AppModule } from '../app.module';
import { Money } from '../common/money';
import { DatabaseService } from './database.service';
import { LedgerService } from '../ledger/ledger.service';
import { SystemAccount } from '../ledger/ledger.types';
import { AuthService } from '../auth/auth.service';

/**
 * `npm run seed`
 *
 * Creates two demo accounts with opening balances so the API can be explored
 * immediately — funding normally requires a real provider round trip.
 *
 * Unlike `migrate`, this script boots the Nest container, so it is compiled by
 * tsc rather than run through tsx: esbuild does not emit `design:paramtypes`
 * metadata, and without it Nest cannot resolve constructor dependencies.
 *
 * The opening balances are posted as proper balanced journal entries against
 * the equity account, exactly as a real opening balance would be. Nothing here
 * writes a balance directly; the trial balance still reconciles afterwards.
 */
async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  const db = app.get(DatabaseService);
  const ledger = app.get(LedgerService);
  const auth = app.get(AuthService);

  const demoUsers = [
    // Ada is promoted to ADMIN below so the operator endpoints under
    // /v1/admin are explorable. There is deliberately no API that can grant
    // the role — an endpoint that promotes an account to administrator is a
    // privilege-escalation hole however carefully it is guarded — so it is
    // done here, in SQL, as an explicit operator action.
    { email: 'ada@example.com', fullName: 'Ada Lovelace', opening: 5_000_000, admin: true },
    { email: 'grace@example.com', fullName: 'Grace Hopper', opening: 2_500_000, admin: false },
  ];

  console.log('\nSeeding demo data…\n');

  for (const demo of demoUsers) {
    let walletId: string;
    let token: string;

    try {
      const result = await auth.register({
        email: demo.email,
        password: 'demo-password-2024',
        fullName: demo.fullName,
      });
      walletId = result.wallet.id;
      token = result.accessToken;
    } catch {
      const result = await auth.login({
        email: demo.email,
        password: 'demo-password-2024',
      });
      walletId = result.wallet.id;
      token = result.accessToken;
      console.log(`  ${demo.email} already existed; reusing it.`);
    }

    const { rows: existing } = await db.query<{ balance: string }>(
      `SELECT b.balance FROM wallets w
         JOIN account_balances b ON b.account_id = w.account_id
        WHERE w.id = $1`,
      [walletId],
    );

    if (Number(existing[0]?.balance ?? 0) === 0) {
      await db.transaction(async (tx) => {
        const { rows: wallet } = await tx.query<{ account_id: string }>(
          'SELECT account_id FROM wallets WHERE id = $1',
          [walletId],
        );
        const { rows: equity } = await tx.query<{ id: string }>(
          'SELECT id FROM accounts WHERE code = $1',
          [SystemAccount.openingBalances('NGN')],
        );

        await ledger.postEntry(tx, {
          reference: `SEED_OPENING_${walletId}`,
          kind: 'ADJUSTMENT',
          currency: 'NGN',
          narration: 'Demo opening balance',
          metadata: { seeded: true },
          lines: [
            {
              accountId: equity[0].id,
              direction: 'DEBIT',
              amount: Money.of(demo.opening, 'NGN'),
            },
            {
              accountId: wallet[0].account_id,
              direction: 'CREDIT',
              amount: Money.of(demo.opening, 'NGN'),
            },
          ],
        });
      });
    }

    if (demo.admin) {
      await db.query(`UPDATE users SET role = 'ADMIN' WHERE lower(email) = lower($1)`, [
        demo.email,
      ]);
    }

    console.log(`  ${demo.fullName} <${demo.email}>${demo.admin ? '  [ADMIN]' : ''}`);
    console.log(`    password : demo-password-2024`);
    console.log(`    wallet   : ${walletId}`);
    console.log(`    balance  : ${Money.of(demo.opening, 'NGN').format()}`);
    console.log(`    token    : ${token.slice(0, 32)}…\n`);
  }

  const trialBalance = await ledger.trialBalance(db.executor, 'NGN');
  console.log(
    `Trial balance: debits ${trialBalance.totalDebits.format()} / credits ${trialBalance.totalCredits.format()} — ${
      trialBalance.balanced ? 'balanced' : 'NOT BALANCED'
    }\n`,
  );

  await app.close();
}

main().catch((error: unknown) => {
  console.error('Seed failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
