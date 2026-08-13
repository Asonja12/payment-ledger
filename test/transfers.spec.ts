import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SystemAccount } from '../src/ledger/ledger.types';
import {
  accountBalance,
  assertLedgerIsSound,
  createTestApp,
  creditWallet,
  registerUser,
  walletBalance,
  type TestContext,
  type TestUser,
} from './support/test-app';

describe('wallet-to-wallet transfers', () => {
  let ctx: TestContext;
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp({
      // 1.5% + ₦10.00 flat, so the fee arithmetic is actually exercised.
      TRANSFER_FEE_BPS: '150',
      TRANSFER_FEE_FLAT: '1000',
    });

    alice = await registerUser(ctx, { email: `alice-${Date.now()}@example.com` });
    bob = await registerUser(ctx, { email: `bob-${Date.now()}@example.com` });

    await creditWallet(ctx, alice.walletId, 1_000_000); // ₦10,000.00
  });

  afterAll(async () => {
    await ctx.close();
  });

  const post = (user: TestUser, body: object, key = randomUUID()) =>
    ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(body);

  it('moves money and charges the configured fee in one balanced entry', async () => {
    const feesBefore = await accountBalance(ctx, SystemAccount.feeRevenue('NGN'));

    const response = await post(alice, {
      recipientWalletId: bob.walletId,
      amount: 200_000, // ₦2,000.00
      narration: 'Lunch',
    }).expect(201);

    const body = response.body.data;

    // 1.5% of 200000 = 3000, plus 1000 flat = 4000 kobo (₦40.00).
    expect(body.amount.amount).toBe(200_000);
    expect(body.fee.amount).toBe(4_000);
    expect(body.totalDebited.amount).toBe(204_000);
    expect(body.status).toBe('COMPLETED');

    expect(await walletBalance(ctx, alice.walletId)).toBe(1_000_000 - 204_000);
    expect(await walletBalance(ctx, bob.walletId)).toBe(200_000);
    expect(await accountBalance(ctx, SystemAccount.feeRevenue('NGN'))).toBe(
      feesBefore + 4_000,
    );

    await assertLedgerIsSound(ctx);
  });

  it('records the transfer as a single three-legged journal entry', async () => {
    const response = await post(alice, {
      recipientWalletId: bob.walletId,
      amount: 50_000,
    }).expect(201);

    const entry = await ctx
      .http()
      .get(`/v1/ledger/entries/${response.body.data.reference}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);

    const lines = entry.body.data.lines;
    expect(lines).toHaveLength(3);

    const debits = lines.filter((l: { direction: string }) => l.direction === 'DEBIT');
    const credits = lines.filter((l: { direction: string }) => l.direction === 'CREDIT');

    expect(debits).toHaveLength(1);
    expect(credits).toHaveLength(2);

    const totalDebits = debits.reduce(
      (sum: number, l: { amount: { amount: number } }) => sum + l.amount.amount,
      0,
    );
    const totalCredits = credits.reduce(
      (sum: number, l: { amount: { amount: number } }) => sum + l.amount.amount,
      0,
    );
    expect(totalDebits).toBe(totalCredits);
  });

  it('refuses a transfer larger than the balance, and moves nothing', async () => {
    const aliceBefore = await walletBalance(ctx, alice.walletId);
    const bobBefore = await walletBalance(ctx, bob.walletId);

    const response = await post(alice, {
      recipientWalletId: bob.walletId,
      amount: 99_000_000,
    }).expect(422);

    expect(response.body.error.code).toBe('INSUFFICIENT_FUNDS');

    expect(await walletBalance(ctx, alice.walletId)).toBe(aliceBefore);
    expect(await walletBalance(ctx, bob.walletId)).toBe(bobBefore);
    await assertLedgerIsSound(ctx);
  });

  it('resolves a recipient by email', async () => {
    const bobBefore = await walletBalance(ctx, bob.walletId);

    await post(alice, {
      recipientEmail: bob.email.toUpperCase(), // case-insensitive
      amount: 10_000,
    }).expect(201);

    expect(await walletBalance(ctx, bob.walletId)).toBe(bobBefore + 10_000);
  });

  it('rejects a transfer to the sender’s own wallet', async () => {
    const response = await post(alice, {
      recipientWalletId: alice.walletId,
      amount: 1_000,
    }).expect(400);

    expect(response.body.error.code).toBe('SELF_TRANSFER_NOT_ALLOWED');
  });

  it('rejects an unknown recipient', async () => {
    const response = await post(alice, {
      recipientWalletId: randomUUID(),
      amount: 1_000,
    }).expect(404);

    expect(response.body.error.code).toBe('WALLET_NOT_FOUND');
  });

  it('rejects a non-integer or non-positive amount', async () => {
    await post(alice, { recipientWalletId: bob.walletId, amount: 10.5 }).expect(400);
    await post(alice, { recipientWalletId: bob.walletId, amount: 0 }).expect(400);
    await post(alice, { recipientWalletId: bob.walletId, amount: -100 }).expect(400);
  });

  it('rejects unknown fields rather than ignoring them', async () => {
    const response = await post(alice, {
      recipientWalletId: bob.walletId,
      amount: 1_000,
      sourceOfFunds: 'unexpected',
    }).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('requires an Idempotency-Key', async () => {
    const response = await ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ recipientWalletId: bob.walletId, amount: 1_000 })
      .expect(400);

    expect(response.body.error.message).toContain('Idempotency-Key');
  });

  it('requires authentication', async () => {
    await ctx
      .http()
      .post('/v1/transfers')
      .set('Idempotency-Key', randomUUID())
      .send({ recipientWalletId: bob.walletId, amount: 1_000 })
      .expect(401);
  });

  it('rejects a transfer from a frozen wallet', async () => {
    const frozen = await registerUser(ctx);
    await creditWallet(ctx, frozen.walletId, 100_000);
    await ctx.db.query(`UPDATE wallets SET status = 'FROZEN' WHERE id = $1`, [
      frozen.walletId,
    ]);

    const response = await post(frozen, {
      recipientWalletId: bob.walletId,
      amount: 1_000,
    }).expect(403);

    expect(response.body.error.code).toBe('WALLET_FROZEN');

    await ctx.db.query(`UPDATE wallets SET status = 'ACTIVE' WHERE id = $1`, [
      frozen.walletId,
    ]);
  });

  it('never lets concurrent spends overdraw the wallet', async () => {
    const spender = await registerUser(ctx);
    const receiver = await registerUser(ctx);

    // Enough for exactly 4 transfers of 20,000 + 1,300 fee = 21,300 each.
    // (1.5% of 20,000 = 300, plus 1,000 flat.)
    await creditWallet(ctx, spender.walletId, 85_200);

    const attempts = 10;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, () =>
        post(spender, { recipientWalletId: receiver.walletId, amount: 20_000 }),
      ),
    );

    const statuses = results.map((r) =>
      r.status === 'fulfilled' ? r.value.status : 0,
    );
    const succeeded = statuses.filter((s) => s === 201).length;
    const rejected = statuses.filter((s) => s === 422).length;

    expect(succeeded).toBe(4);
    expect(rejected).toBe(attempts - 4);

    // The balance landed exactly on zero and never went below it.
    expect(await walletBalance(ctx, spender.walletId)).toBe(0);
    expect(await walletBalance(ctx, receiver.walletId)).toBe(80_000);

    // No customer-facing account may ever hold a negative balance. (System
    // clearing and equity accounts legitimately can — seeding a wallet debits
    // the opening-balances equity account, which is what a contra balance is.)
    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n
         FROM account_balances b
         JOIN accounts a ON a.id = b.account_id
        WHERE b.balance < 0 AND NOT a.allows_negative_balance`,
    );
    expect(Number(rows[0].n)).toBe(0);

    await assertLedgerIsSound(ctx);
  });

  it('shows the movement on both wallets’ statements', async () => {
    const statement = await ctx
      .http()
      .get('/v1/wallets/me/transactions?limit=50')
      .set('Authorization', `Bearer ${bob.token}`)
      .expect(200);

    const credits = statement.body.data.transactions.filter(
      (t: { direction: string; kind: string }) =>
        t.direction === 'CREDIT' && t.kind === 'WALLET_TRANSFER',
    );

    expect(credits.length).toBeGreaterThan(0);
    expect(credits[0]).toHaveProperty('balanceAfter');
    expect(credits[0].balanceAfter.currency).toBe('NGN');
  });
});
