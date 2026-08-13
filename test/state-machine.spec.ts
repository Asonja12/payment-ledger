import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertLedgerIsSound,
  createTestApp,
  creditWallet,
  makeAdmin,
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

/**
 * Lifecycle state machines, enforced by the database.
 *
 * These are written as raw SQL on purpose. Asserting that the *service* refuses
 * an illegal transition only proves the service remembers to check; the point of
 * putting the rule in a trigger is that it holds for a migration script, a
 * psql session at 3am, and a code path nobody has written yet. So the tests
 * bypass the application entirely and confirm the database says no.
 */
describe('lifecycle state machines', () => {
  let ctx: TestContext;
  let user: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    user = await registerUser(ctx);
    await makeAdmin(ctx, user.id);
    await creditWallet(ctx, user.walletId, 5_000_000);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const startWithdrawal = async (amount: number): Promise<string> => {
    const response = await ctx
      .http()
      .post('/v1/withdrawals')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount, ...RECIPIENT })
      .expect(202);
    return response.body.data.reference;
  };

  const setPayoutStatus = (reference: string, status: string) =>
    ctx.db.query(`UPDATE payouts SET status = $2 WHERE reference = $1`, [
      reference,
      status,
    ]);

  describe('payouts', () => {
    it('refuses to walk a settled payout back to PENDING', async () => {
      const reference = await startWithdrawal(100_000);
      await setPayoutStatus(reference, 'SUCCEEDED');

      /**
       * The bug this closes: a payout returned to PENDING becomes eligible for
       * settlement again, and the settlement path would post a second entry
       * against a payout whose money has already left.
       */
      await expect(setPayoutStatus(reference, 'PENDING')).rejects.toMatchObject({
        code: 'LGR06',
      });

      const { rows } = await ctx.db.query<{ status: string }>(
        'SELECT status FROM payouts WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('SUCCEEDED');
    });

    it('refuses to reverse a payout that has already settled', async () => {
      const reference = await startWithdrawal(110_000);
      await setPayoutStatus(reference, 'SUCCEEDED');

      await expect(setPayoutStatus(reference, 'REVERSED')).rejects.toMatchObject(
        { code: 'LGR06' },
      );
    });

    it('refuses to settle a payout that has already been reversed', async () => {
      const reference = await startWithdrawal(120_000);
      await setPayoutStatus(reference, 'REVERSED');

      await expect(
        setPayoutStatus(reference, 'SUCCEEDED'),
      ).rejects.toMatchObject({ code: 'LGR06' });
    });

    it('allows the transitions the payout lifecycle actually needs', async () => {
      const reference = await startWithdrawal(130_000);

      // PENDING -> PROCESSING happens on the provider handoff.
      await setPayoutStatus(reference, 'PROCESSING');
      // PROCESSING -> SUCCEEDED on a settlement webhook.
      await setPayoutStatus(reference, 'SUCCEEDED');

      const { rows } = await ctx.db.query<{ status: string }>(
        'SELECT status FROM payouts WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('SUCCEEDED');
    });

    it('still allows FAILED -> REVERSED, so stranded funds can be released', async () => {
      const reference = await startWithdrawal(140_000);
      await setPayoutStatus(reference, 'FAILED');

      // FAILED is deliberately not terminal: a payout can be marked failed
      // while its funds are still reserved, and refusing the release here
      // would strand a customer's money in the clearing account forever.
      await setPayoutStatus(reference, 'REVERSED');

      const { rows } = await ctx.db.query<{ status: string }>(
        'SELECT status FROM payouts WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('REVERSED');
    });

    it('permits an idempotent write of the same status', async () => {
      const reference = await startWithdrawal(150_000);
      await setPayoutStatus(reference, 'PROCESSING');
      // Not a transition, so not blocked — plenty of UPDATEs touch other
      // columns and re-assert the status they already had.
      await setPayoutStatus(reference, 'PROCESSING');
    });
  });

  describe('payment intents', () => {
    const createIntent = async (reference: string) => {
      await ctx.db.query(
        `INSERT INTO payment_intents
           (reference, user_id, wallet_id, amount, currency, provider)
         VALUES ($1, $2, $3, '100000', 'NGN', 'paystack')`,
        [reference, user.id, user.walletId],
      );
    };

    it('refuses to re-open an intent that already succeeded', async () => {
      await createIntent('INT_STATE_1');
      await ctx.db.query(
        `UPDATE payment_intents SET status = 'SUCCEEDED' WHERE reference = 'INT_STATE_1'`,
      );

      // SUCCEEDED is terminal, and that is exactly what makes a redelivered
      // charge.success a no-op rather than a second credit.
      await expect(
        ctx.db.query(
          `UPDATE payment_intents SET status = 'PENDING' WHERE reference = 'INT_STATE_1'`,
        ),
      ).rejects.toMatchObject({ code: 'LGR06' });
    });

    it('allows FAILED -> SUCCEEDED, because a retried charge can genuinely settle', async () => {
      await createIntent('INT_STATE_2');
      await ctx.db.query(
        `UPDATE payment_intents SET status = 'FAILED' WHERE reference = 'INT_STATE_2'`,
      );

      // The ledger must record the money that exists, not the money we expected.
      await ctx.db.query(
        `UPDATE payment_intents SET status = 'SUCCEEDED' WHERE reference = 'INT_STATE_2'`,
      );

      const { rows } = await ctx.db.query<{ status: string }>(
        `SELECT status FROM payment_intents WHERE reference = 'INT_STATE_2'`,
      );
      expect(rows[0].status).toBe('SUCCEEDED');
    });
  });

  describe('wallets', () => {
    it('refuses to reopen a closed wallet', async () => {
      const closable = await registerUser(ctx);

      await ctx.db.query(`UPDATE wallets SET status = 'CLOSED' WHERE id = $1`, [
        closable.walletId,
      ]);

      await expect(
        ctx.db.query(`UPDATE wallets SET status = 'ACTIVE' WHERE id = $1`, [
          closable.walletId,
        ]),
      ).rejects.toMatchObject({ code: 'LGR06' });
    });

    it('lets an admin freeze and unfreeze through the API', async () => {
      const target = await registerUser(ctx);
      await creditWallet(ctx, target.walletId, 200_000);

      await ctx
        .http()
        .post(`/v1/admin/wallets/${target.walletId}/freeze`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ reason: 'Suspected account takeover, ticket SUP-4821' })
        .expect(201);

      // A frozen wallet cannot spend.
      const blocked = await ctx
        .http()
        .post('/v1/transfers')
        .set('Authorization', `Bearer ${target.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 10_000, recipientWalletId: user.walletId })
        .expect(403);
      expect(blocked.body.error.code).toBe('WALLET_FROZEN');

      // ...but freezing does not touch the balance. It is a control on new
      // movement, not a seizure.
      expect(await walletBalance(ctx, target.walletId)).toBe(200_000);

      await ctx
        .http()
        .post(`/v1/admin/wallets/${target.walletId}/unfreeze`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ reason: 'Identity confirmed, ticket SUP-4821 closed' })
        .expect(201);

      await ctx
        .http()
        .post('/v1/transfers')
        .set('Authorization', `Bearer ${target.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 10_000, recipientWalletId: user.walletId })
        .expect(201);

      await assertLedgerIsSound(ctx);
    });

    it('records both the freeze and the reason that justified it', async () => {
      const target = await registerUser(ctx);

      await ctx
        .http()
        .post(`/v1/admin/wallets/${target.walletId}/freeze`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ reason: 'Chargeback investigation, ticket SUP-9000' })
        .expect(201);

      const { rows } = await ctx.db.query<{
        event: string;
        actor_type: string;
        actor_id: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT event, actor_type, actor_id, metadata FROM audit_events
          WHERE entity_type = 'wallet' AND entity_id = $1 AND event = 'wallet.frozen'`,
        [target.walletId],
      );

      expect(rows[0].actor_type).toBe('ADMIN');
      expect(rows[0].actor_id).toBe(user.id);
      expect(rows[0].metadata.reason).toContain('SUP-9000');
      expect(rows[0].metadata.from).toBe('ACTIVE');
      expect(rows[0].metadata.to).toBe('FROZEN');
    });

    it('rejects an administrative action with no justification', async () => {
      const target = await registerUser(ctx);

      await ctx
        .http()
        .post(`/v1/admin/wallets/${target.walletId}/freeze`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({})
        .expect(400);

      await ctx
        .http()
        .post(`/v1/admin/wallets/${target.walletId}/freeze`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ reason: 'short' })
        .expect(400);
    });
  });
});
