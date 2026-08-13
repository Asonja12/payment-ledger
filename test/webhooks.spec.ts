import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SystemAccount } from '../src/ledger/ledger.types';
import {
  TEST_FLUTTERWAVE_HASH,
  accountBalance,
  assertLedgerIsSound,
  createTestApp,
  creditWallet,
  paystackSignature,
  registerUser,
  walletBalance,
  type TestContext,
  type TestUser,
} from './support/test-app';

const RECIPIENT = {
  bankCode: '058',
  accountNumber: '0123456789',
  accountName: 'Ada Lovelace',
};

describe('provider webhooks', () => {
  let ctx: TestContext;
  let user: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    user = await registerUser(ctx);
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** Posts a webhook exactly as Paystack would: raw JSON plus an HMAC header. */
  const sendPaystack = (payload: unknown, signature?: string) => {
    const raw = JSON.stringify(payload);
    return ctx
      .http()
      .post('/v1/webhooks/paystack')
      .set('x-paystack-signature', signature ?? paystackSignature(raw))
      .set('content-type', 'application/json')
      .send(raw);
  };

  const startFunding = async (amount: number): Promise<string> => {
    const response = await ctx
      .http()
      .post('/v1/funding')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount })
      .expect(201);

    return response.body.data.reference;
  };

  describe('signature verification', () => {
    it('rejects a webhook with no signature', async () => {
      const response = await ctx
        .http()
        .post('/v1/webhooks/paystack')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ event: 'charge.success', data: {} }))
        .expect(401);

      expect(response.body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('rejects a webhook signed with the wrong key', async () => {
      const raw = JSON.stringify({ event: 'charge.success', data: { id: 1 } });
      await sendPaystack(
        { event: 'charge.success', data: { id: 1 } },
        paystackSignature(raw, 'sk_test_the_wrong_secret'),
      ).expect(401);
    });

    it('rejects a payload tampered with after signing', async () => {
      const original = { event: 'charge.success', data: { id: 9, amount: 1_000 } };
      const signature = paystackSignature(JSON.stringify(original));

      // Same signature, inflated amount — the attack this check exists for.
      await sendPaystack(
        { event: 'charge.success', data: { id: 9, amount: 100_000_000 } },
        signature,
      ).expect(401);
    });

    it('rejects a Flutterwave webhook with the wrong verif-hash', async () => {
      await ctx
        .http()
        .post('/v1/webhooks/flutterwave')
        .set('verif-hash', 'not-the-configured-hash')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ event: 'charge.completed', data: {} }))
        .expect(401);
    });

    it('rejects an unknown provider', async () => {
      await ctx.http().post('/v1/webhooks/stripe').send({}).expect(400);
    });

    it('records nothing at all for an unverified webhook', async () => {
      const before = await ctx.db.query<{ n: string }>(
        'SELECT count(*) AS n FROM webhook_events',
      );

      await ctx
        .http()
        .post('/v1/webhooks/paystack')
        .set('x-paystack-signature', 'deadbeef')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ event: 'charge.success', data: { id: 999 } }))
        .expect(401);

      const after = await ctx.db.query<{ n: string }>(
        'SELECT count(*) AS n FROM webhook_events',
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
    });
  });

  describe('funding a wallet', () => {
    it('credits the wallet on a verified charge.success', async () => {
      const reference = await startFunding(1_000_000);

      const walletBefore = await walletBalance(ctx, user.walletId);
      const pspBefore = await accountBalance(
        ctx,
        SystemAccount.paystackSettlement('NGN'),
      );

      const response = await sendPaystack({
        event: 'charge.success',
        data: {
          id: 111_222,
          reference,
          amount: 1_000_000, // Paystack quotes kobo — same unit as the ledger
          currency: 'NGN',
          status: 'success',
          gateway_response: 'Successful',
        },
      }).expect(200);

      expect(response.body.outcome).toBe('PROCESSED');

      // DR PSP settlement asset / CR user wallet liability.
      expect(await walletBalance(ctx, user.walletId)).toBe(walletBefore + 1_000_000);
      expect(
        await accountBalance(ctx, SystemAccount.paystackSettlement('NGN')),
      ).toBe(pspBefore + 1_000_000);

      await assertLedgerIsSound(ctx);
    });

    it('does not credit twice when the provider redelivers', async () => {
      const reference = await startFunding(250_000);

      const payload = {
        event: 'charge.success',
        data: {
          id: 333_444,
          reference,
          amount: 250_000,
          currency: 'NGN',
          status: 'success',
        },
      };

      await sendPaystack(payload).expect(200);
      const afterFirst = await walletBalance(ctx, user.walletId);

      // Providers redeliver on timeout, on non-2xx, and sometimes for no
      // reason. Every redelivery must be a no-op.
      const second = await sendPaystack(payload).expect(200);
      const third = await sendPaystack(payload).expect(200);

      expect(second.body.outcome).toBe('DUPLICATE');
      expect(third.body.outcome).toBe('DUPLICATE');
      expect(await walletBalance(ctx, user.walletId)).toBe(afterFirst);

      const { rows } = await ctx.db.query<{ n: string }>(
        'SELECT count(*) AS n FROM journal_entries WHERE reference = $1',
        [reference],
      );
      expect(Number(rows[0].n)).toBe(1);

      await assertLedgerIsSound(ctx);
    });

    it('counts redeliveries without counting them as processing attempts', async () => {
      const { rows } = await ctx.db.query<{
        attempts: number;
        deliveries: number;
        status: string;
      }>(
        `SELECT attempts, deliveries, status FROM webhook_events
          WHERE event_id = 'charge.success:333444'`,
      );

      // Three deliveries arrived...
      expect(Number(rows[0].deliveries)).toBe(3);

      // ...but the event was only ever *processed* once. The two counters are
      // separate on purpose: `attempts` drives the retry backoff and the
      // dead-letter threshold, so folding duplicate deliveries into it would
      // march a perfectly healthy event towards the dead-letter queue.
      expect(Number(rows[0].attempts)).toBe(1);
      expect(rows[0].status).toBe('PROCESSED');
    });

    it('credits what actually settled when it differs from the intent', async () => {
      const reference = await startFunding(500_000);
      const before = await walletBalance(ctx, user.walletId);

      // The customer paid less than they said they would — a real scenario.
      // The ledger must reflect the money that exists, not the money intended.
      await sendPaystack({
        event: 'charge.success',
        data: { id: 555_666, reference, amount: 300_000, currency: 'NGN' },
      }).expect(200);

      expect(await walletBalance(ctx, user.walletId)).toBe(before + 300_000);

      const entry = await ctx.ledger.findEntryByReference(
        ctx.db.executor,
        reference,
      );
      expect(entry?.metadata.amountMismatch).toBe(true);
      expect(entry?.metadata.intendedAmountMinor).toBe('500000');

      await assertLedgerIsSound(ctx);
    });

    it('credits nothing on charge.failed', async () => {
      const reference = await startFunding(100_000);
      const before = await walletBalance(ctx, user.walletId);

      await sendPaystack({
        event: 'charge.failed',
        data: {
          id: 777_888,
          reference,
          amount: 100_000,
          currency: 'NGN',
          gateway_response: 'Insufficient funds on card',
        },
      }).expect(200);

      expect(await walletBalance(ctx, user.walletId)).toBe(before);

      const status = await ctx
        .http()
        .get(`/v1/funding/${reference}`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(status.body.data.status).toBe('FAILED');
    });

    it('ignores an event type it does not act on', async () => {
      const response = await sendPaystack({
        event: 'customeridentification.success',
        data: { id: 424_242, reference: 'irrelevant' },
      }).expect(200);

      expect(response.body.outcome).toBe('IGNORED');
    });

    it('accepts a Flutterwave charge, converting from major units', async () => {
      const fundResponse = await ctx
        .http()
        .post('/v1/funding')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 750_000, provider: 'flutterwave' })
        .expect(201);

      const reference = fundResponse.body.data.reference;
      const before = await walletBalance(ctx, user.walletId);

      // Flutterwave quotes naira, not kobo: 7500.00 naira = 750000 kobo.
      await ctx
        .http()
        .post('/v1/webhooks/flutterwave')
        .set('verif-hash', TEST_FLUTTERWAVE_HASH)
        .set('content-type', 'application/json')
        .send(
          JSON.stringify({
            event: 'charge.completed',
            data: {
              id: 987_654,
              tx_ref: reference,
              flw_ref: 'FLW-REF-1',
              amount: 7500.0,
              currency: 'NGN',
              status: 'successful',
            },
          }),
        )
        .expect(200);

      expect(await walletBalance(ctx, user.walletId)).toBe(before + 750_000);
      expect(
        await accountBalance(ctx, SystemAccount.flutterwaveSettlement('NGN')),
      ).toBeGreaterThan(0);

      await assertLedgerIsSound(ctx);
    });
  });

  describe('payout webhooks', () => {
    it('settles a withdrawal on transfer.success', async () => {
      await creditWallet(ctx, user.walletId, 1_000_000);

      const withdrawal = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 400_000, ...RECIPIENT })
        .expect(202);

      const reference = withdrawal.body.data.reference;
      const pendingBefore = await accountBalance(
        ctx,
        SystemAccount.payoutsPending('NGN'),
      );

      await sendPaystack({
        event: 'transfer.success',
        data: {
          id: 900_001,
          reference,
          transfer_code: 'TRF_abc123',
          amount: 400_000,
          currency: 'NGN',
          status: 'success',
        },
      }).expect(200);

      expect(await accountBalance(ctx, SystemAccount.payoutsPending('NGN'))).toBe(
        pendingBefore - 402_500,
      );

      const status = await ctx
        .http()
        .get(`/v1/withdrawals/${reference}`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(status.body.data.status).toBe('SUCCEEDED');

      await assertLedgerIsSound(ctx);
    });

    it('returns the money to the wallet on transfer.failed', async () => {
      const withdrawal = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 200_000, ...RECIPIENT })
        .expect(202);

      const reference = withdrawal.body.data.reference;
      const afterReserve = await walletBalance(ctx, user.walletId);

      await sendPaystack({
        event: 'transfer.failed',
        data: {
          id: 900_002,
          reference,
          amount: 200_000,
          currency: 'NGN',
          status: 'failed',
          reason: 'Account does not exist',
        },
      }).expect(200);

      expect(await walletBalance(ctx, user.walletId)).toBe(afterReserve + 202_500);

      const status = await ctx
        .http()
        .get(`/v1/withdrawals/${reference}`)
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);
      expect(status.body.data.status).toBe('REVERSED');
      expect(status.body.data.failureReason).toContain('Account does not exist');

      await assertLedgerIsSound(ctx);
    });

    it('does not double-refund when a failure webhook is redelivered', async () => {
      const withdrawal = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 150_000, ...RECIPIENT })
        .expect(202);

      const reference = withdrawal.body.data.reference;

      const payload = {
        event: 'transfer.failed',
        data: {
          id: 900_003,
          reference,
          amount: 150_000,
          currency: 'NGN',
          status: 'failed',
        },
      };

      await sendPaystack(payload).expect(200);
      const afterFirst = await walletBalance(ctx, user.walletId);

      await sendPaystack(payload).expect(200);
      expect(await walletBalance(ctx, user.walletId)).toBe(afterFirst);

      await assertLedgerIsSound(ctx);
    });
  });

  describe('event storage', () => {
    it('stores every verified event with its status', async () => {
      const { rows } = await ctx.db.query<{
        status: string;
        provider: string;
        event_type: string;
      }>('SELECT status, provider, event_type FROM webhook_events ORDER BY received_at');

      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => ['PROCESSED', 'IGNORED'].includes(r.status))).toBe(true);
      expect(rows.some((r) => r.provider === 'flutterwave')).toBe(true);
    });
  });
});
