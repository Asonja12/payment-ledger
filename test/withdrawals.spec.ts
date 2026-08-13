import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { SystemAccount } from '../src/ledger/ledger.types';
import { WithdrawalsService } from '../src/withdrawals/withdrawals.service';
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

const PENDING = SystemAccount.payoutsPending('NGN');
const FEES = SystemAccount.feeRevenue('NGN');
const PSP = SystemAccount.paystackSettlement('NGN');

const RECIPIENT = {
  bankCode: '058',
  accountNumber: '0123456789',
  accountName: 'Ada Lovelace',
};

describe('withdrawals (reserve → settle / reverse)', () => {
  let ctx: TestContext;
  let user: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp({ WITHDRAWAL_FEE_FLAT: '2500' }); // ₦25.00
    user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 5_000_000); // ₦50,000.00
  });

  afterEach(() => {
    ctx.paystack.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  const withdraw = (body: object, key = randomUUID()) =>
    ctx
      .http()
      .post('/v1/withdrawals')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(body);

  it('debits the wallet immediately and parks the funds in payouts-in-flight', async () => {
    const walletBefore = await walletBalance(ctx, user.walletId);
    const pendingBefore = await accountBalance(ctx, PENDING);

    const response = await withdraw({
      amount: 1_000_000, // ₦10,000.00
      ...RECIPIENT,
    }).expect(202);

    const body = response.body.data;
    expect(body.status).toBe('PROCESSING');
    expect(body.amount.amount).toBe(1_000_000);
    expect(body.fee.amount).toBe(2_500);
    expect(body.totalDebited.amount).toBe(1_002_500);

    // The money has left the spendable balance, so it cannot be spent twice
    // while the payout is in flight.
    expect(await walletBalance(ctx, user.walletId)).toBe(walletBefore - 1_002_500);
    expect(await accountBalance(ctx, PENDING)).toBe(pendingBefore + 1_002_500);

    // ...and the account number is never echoed back in full.
    expect(body.recipient.accountNumber).toBe('******6789');

    await assertLedgerIsSound(ctx);
  });

  it('masks the account number in the ledger narration too', async () => {
    const { rows } = await ctx.db.query<{ narration: string }>(
      `SELECT narration FROM journal_entries
        WHERE kind = 'WITHDRAWAL_RESERVE' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(rows[0].narration).not.toContain('0123456789');
    expect(rows[0].narration).toContain('6789');
  });

  it('settles on a success webhook: pending clears, fee becomes revenue', async () => {
    const response = await withdraw({ amount: 500_000, ...RECIPIENT }).expect(202);
    const reference = response.body.data.reference;

    const pendingBefore = await accountBalance(ctx, PENDING);
    const feesBefore = await accountBalance(ctx, FEES);
    const pspBefore = await accountBalance(ctx, PSP);
    const walletBefore = await walletBalance(ctx, user.walletId);

    await ctx.db.transaction((tx) =>
      ctx.app.get(WithdrawalsService).settle(tx, reference, 'TRF_provider_ref'),
    );

    expect(await accountBalance(ctx, PENDING)).toBe(pendingBefore - 502_500);
    expect(await accountBalance(ctx, FEES)).toBe(feesBefore + 2_500);
    // Crediting an asset reduces it: the money genuinely left our PSP float.
    expect(await accountBalance(ctx, PSP)).toBe(pspBefore - 500_000);
    // The wallet is untouched — it was already debited at reserve time.
    expect(await walletBalance(ctx, user.walletId)).toBe(walletBefore);

    const payout = await ctx
      .http()
      .get(`/v1/withdrawals/${reference}`)
      .set('Authorization', `Bearer ${user.token}`)
      .expect(200);
    expect(payout.body.data.status).toBe('SUCCEEDED');

    await assertLedgerIsSound(ctx);
  });

  it('returns the full amount including the fee when the payout is reversed', async () => {
    const response = await withdraw({ amount: 300_000, ...RECIPIENT }).expect(202);
    const reference = response.body.data.reference;

    const walletAfterReserve = await walletBalance(ctx, user.walletId);
    const feesBefore = await accountBalance(ctx, FEES);

    await ctx.app.get(WithdrawalsService).reverse(reference, 'Bank rejected');

    // The user is made whole, fee included — no fee is kept for a transfer
    // that never happened.
    expect(await walletBalance(ctx, user.walletId)).toBe(
      walletAfterReserve + 302_500,
    );
    expect(await accountBalance(ctx, FEES)).toBe(feesBefore);

    const payout = await ctx
      .http()
      .get(`/v1/withdrawals/${reference}`)
      .set('Authorization', `Bearer ${user.token}`)
      .expect(200);
    expect(payout.body.data.status).toBe('REVERSED');

    await assertLedgerIsSound(ctx);
  });

  it('is idempotent: settling twice posts only once', async () => {
    const response = await withdraw({ amount: 200_000, ...RECIPIENT }).expect(202);
    const reference = response.body.data.reference;

    const service = ctx.app.get(WithdrawalsService);

    const first = await ctx.db.transaction((tx) => service.settle(tx, reference));
    const pendingAfterFirst = await accountBalance(ctx, PENDING);

    const second = await ctx.db.transaction((tx) => service.settle(tx, reference));

    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    expect(await accountBalance(ctx, PENDING)).toBe(pendingAfterFirst);

    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM journal_entries
        WHERE kind = 'WITHDRAWAL_SETTLEMENT' AND reference = $1`,
      [`${reference}#SETTLE`],
    );
    expect(Number(rows[0].n)).toBe(1);

    await assertLedgerIsSound(ctx);
  });

  it('refuses to reverse a payout that already settled', async () => {
    const response = await withdraw({ amount: 150_000, ...RECIPIENT }).expect(202);
    const reference = response.body.data.reference;

    const service = ctx.app.get(WithdrawalsService);

    await ctx.db.transaction((tx) => service.settle(tx, reference));
    const walletAfterSettle = await walletBalance(ctx, user.walletId);

    const result = await service.reverse(reference, 'late failure notice');

    expect(result.reversed).toBe(false);
    expect(await walletBalance(ctx, user.walletId)).toBe(walletAfterSettle);
    await assertLedgerIsSound(ctx);
  });

  it('releases the reservation when the provider call throws', async () => {
    ctx.paystack.payoutBehaviour = 'throw';

    const walletBefore = await walletBalance(ctx, user.walletId);
    const pendingBefore = await accountBalance(ctx, PENDING);

    await withdraw({ amount: 400_000, ...RECIPIENT }).expect(502);

    // Reserved, then released: the user's money is not stranded.
    expect(await walletBalance(ctx, user.walletId)).toBe(walletBefore);
    expect(await accountBalance(ctx, PENDING)).toBe(pendingBefore);

    await assertLedgerIsSound(ctx);
  });

  it('reverses immediately when the provider rejects the payout outright', async () => {
    ctx.paystack.payoutBehaviour = 'immediate-failure';

    const walletBefore = await walletBalance(ctx, user.walletId);

    const response = await withdraw({ amount: 250_000, ...RECIPIENT }).expect(202);

    expect(response.body.data.status).toBe('REVERSED');
    expect(await walletBalance(ctx, user.walletId)).toBe(walletBefore);
    await assertLedgerIsSound(ctx);
  });

  it('refuses a withdrawal larger than the balance', async () => {
    const before = await walletBalance(ctx, user.walletId);

    const response = await withdraw({ amount: 40_000_000, ...RECIPIENT }).expect(422);
    expect(response.body.error.code).toBe('INSUFFICIENT_FUNDS');

    expect(await walletBalance(ctx, user.walletId)).toBe(before);
    // Critically, no payout row is left behind claiming to be pending.
    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM payouts WHERE amount = '40000000'`,
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it('enforces the configured minimum', async () => {
    const response = await withdraw({ amount: 100, ...RECIPIENT }).expect(400);
    expect(response.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('validates the bank account number format', async () => {
    await withdraw({ amount: 100_000, ...RECIPIENT, accountNumber: '123' }).expect(400);
  });

  it('never lets concurrent withdrawals overdraw the wallet', async () => {
    const spender = await registerUser(ctx);
    // Enough for exactly 3 withdrawals of 100,000 + 2,500 fee = 102,500 each.
    await creditWallet(ctx, spender.walletId, 307_500);

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        ctx
          .http()
          .post('/v1/withdrawals')
          .set('Authorization', `Bearer ${spender.token}`)
          .set('Idempotency-Key', randomUUID())
          .send({ amount: 100_000, ...RECIPIENT }),
      ),
    );

    const accepted = results.filter(
      (r) => r.status === 'fulfilled' && r.value.status === 202,
    ).length;

    expect(accepted).toBe(3);
    expect(await walletBalance(ctx, spender.walletId)).toBe(0);
    await assertLedgerIsSound(ctx);
  });
});
