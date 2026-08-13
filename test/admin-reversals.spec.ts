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

/**
 * Administrative authorisation and reversals.
 *
 * Two things are being pinned down. First, that privilege is real: an ordinary
 * user cannot reach any of this, and cannot grant themselves the ability to.
 * Second, that a reversal is a *compensating posting* rather than an edit —
 * the original entry survives untouched, which is the only version of "undo"
 * an auditor will accept.
 */
describe('administration and reversals', () => {
  let ctx: TestContext;
  let admin: TestUser;
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await registerUser(ctx);
    alice = await registerUser(ctx);
    bob = await registerUser(ctx);

    await makeAdmin(ctx, admin.id);
    await creditWallet(ctx, alice.walletId, 2_000_000);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const transfer = async (amount: number): Promise<string> => {
    const response = await ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount, recipientWalletId: bob.walletId })
      .expect(201);
    return response.body.data.reference;
  };

  describe('authorisation', () => {
    it('refuses every admin endpoint to an ordinary user', async () => {
      const token = `Bearer ${alice.token}`;

      await ctx.http().get('/v1/admin/discrepancies').set('Authorization', token).expect(403);
      await ctx.http().get('/v1/admin/webhooks/failed').set('Authorization', token).expect(403);
      await ctx
        .http()
        .post(`/v1/admin/wallets/${bob.walletId}/freeze`)
        .set('Authorization', token)
        .send({ reason: 'I would like to freeze this please' })
        .expect(403);
      await ctx
        .http()
        .post('/v1/admin/reconciliation')
        .set('Authorization', token)
        .send({})
        .expect(403);
    });

    it('refuses an unauthenticated caller', async () => {
      await ctx.http().get('/v1/admin/discrepancies').expect(401);
    });

    it('does not let a user register themselves as an admin', async () => {
      const response = await ctx
        .http()
        .post('/v1/auth/register')
        .send({
          email: `escalation-${randomUUID()}@example.com`,
          password: 'correct-horse-battery-1',
          fullName: 'Mallory',
          // Mass assignment: the classic privilege-escalation attempt.
          role: 'ADMIN',
        });

      // `forbidNonWhitelisted` rejects the request outright rather than
      // silently dropping the field, so the client cannot believe it worked.
      expect(response.status).toBe(400);
    });

    it('revokes access immediately, without waiting for the token to expire', async () => {
      const temp = await registerUser(ctx);
      await makeAdmin(ctx, temp.id);

      await ctx
        .http()
        .get('/v1/admin/discrepancies')
        .set('Authorization', `Bearer ${temp.token}`)
        .expect(200);

      // Role revoked. The token is still perfectly valid and unexpired — which
      // is exactly why the role is read from the database rather than carried
      // as a claim.
      await ctx.db.query(`UPDATE users SET role = 'USER' WHERE id = $1`, [
        temp.id,
      ]);

      await ctx
        .http()
        .get('/v1/admin/discrepancies')
        .set('Authorization', `Bearer ${temp.token}`)
        .expect(403);
    });
  });

  describe('reversals', () => {
    it('reverses a transfer by posting its mirror, leaving the original intact', async () => {
      const reference = await transfer(300_000);

      const aliceAfterTransfer = await walletBalance(ctx, alice.walletId);
      const bobAfterTransfer = await walletBalance(ctx, bob.walletId);

      const response = await ctx
        .http()
        .post(`/v1/admin/entries/${reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Transfer sent to the wrong recipient, SUP-3120' })
        .expect(201);

      expect(response.body.data.reference).toBe(`${reference}#REVERSAL`);

      // The money is back where it started.
      expect(await walletBalance(ctx, alice.walletId)).toBe(
        aliceAfterTransfer + 300_000,
      );
      expect(await walletBalance(ctx, bob.walletId)).toBe(
        bobAfterTransfer - 300_000,
      );

      // Both entries exist. The history shows the mistake *and* the correction.
      const { rows } = await ctx.db.query<{
        reference: string;
        kind: string;
        reverses_entry_id: string | null;
      }>(
        `SELECT reference, kind, reverses_entry_id FROM journal_entries
          WHERE reference IN ($1, $2) ORDER BY created_at`,
        [reference, `${reference}#REVERSAL`],
      );

      expect(rows).toHaveLength(2);
      expect(rows[0].reverses_entry_id).toBeNull();
      expect(rows[1].kind).toBe('REVERSAL');
      // The reversal points back at what it undid.
      expect(rows[1].reverses_entry_id).not.toBeNull();

      await assertLedgerIsSound(ctx);
    });

    it('will not reverse the same entry twice', async () => {
      const reference = await transfer(120_000);

      await ctx
        .http()
        .post(`/v1/admin/entries/${reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Duplicate charge reported by the customer' })
        .expect(201);

      const balanceAfterReversal = await walletBalance(ctx, alice.walletId);

      // The derived reference collides on the ledger's UNIQUE index, so a
      // double-clicked reversal is a conflict rather than a second refund.
      const second = await ctx
        .http()
        .post(`/v1/admin/entries/${reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Duplicate charge reported by the customer' })
        .expect(409);

      expect(second.body.error.code).toBe('DUPLICATE_REFERENCE');
      expect(await walletBalance(ctx, alice.walletId)).toBe(balanceAfterReversal);

      await assertLedgerIsSound(ctx);
    });

    it('refuses a reversal that would push a customer wallet negative', async () => {
      const spender = await registerUser(ctx);
      await creditWallet(ctx, spender.walletId, 200_000);

      const response = await ctx
        .http()
        .post('/v1/transfers')
        .set('Authorization', `Bearer ${spender.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 200_000, recipientWalletId: bob.walletId })
        .expect(201);

      // Bob spends what he received, so reversing the transfer would have to
      // take money he no longer holds.
      await ctx
        .http()
        .post('/v1/transfers')
        .set('Authorization', `Bearer ${bob.token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 200_000, recipientWalletId: alice.walletId })
        .expect(201);

      const bobBefore = await walletBalance(ctx, bob.walletId);

      const reversal = await ctx
        .http()
        .post(`/v1/admin/entries/${response.body.data.reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Fraudulent transfer, recovering funds' })
        .expect(422);

      // Forcing it through would overdraw a customer wallet, which is a
      // collections problem rather than something a reversal endpoint decides.
      expect(reversal.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect(await walletBalance(ctx, bob.walletId)).toBe(bobBefore);

      await assertLedgerIsSound(ctx);
    });

    it('records who reversed what, and why', async () => {
      const reference = await transfer(75_000);

      await ctx
        .http()
        .post(`/v1/admin/entries/${reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Customer disputed the transfer, ticket SUP-7777' })
        .expect(201);

      const { rows } = await ctx.db.query<{
        actor_type: string;
        actor_id: string;
        entry_reference: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT actor_type, actor_id, entry_reference, metadata FROM audit_events
          WHERE event = 'ledger.entry.reversed' AND entity_id = $1`,
        [reference],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0].actor_type).toBe('ADMIN');
      expect(rows[0].actor_id).toBe(admin.id);
      expect(rows[0].entry_reference).toBe(`${reference}#REVERSAL`);
      expect(rows[0].metadata.reason).toContain('SUP-7777');
    });

    it('404s on an entry that does not exist', async () => {
      await ctx
        .http()
        .post('/v1/admin/entries/TRF_NOT_A_REAL_REFERENCE/reverse')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Testing the unhappy path here' })
        .expect(404);
    });

    it('leaves the original entry unmodified, as the database insists', async () => {
      const reference = await transfer(50_000);

      const before = await ctx.db.query<{ narration: string; posted_at: Date }>(
        'SELECT narration, posted_at FROM journal_entries WHERE reference = $1',
        [reference],
      );

      await ctx
        .http()
        .post(`/v1/admin/entries/${reference}/reverse`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ reason: 'Verifying immutability of the original' })
        .expect(201);

      const after = await ctx.db.query<{ narration: string; posted_at: Date }>(
        'SELECT narration, posted_at FROM journal_entries WHERE reference = $1',
        [reference],
      );

      expect(after.rows[0].narration).toBe(before.rows[0].narration);
      expect(after.rows[0].posted_at).toEqual(before.rows[0].posted_at);

      // And there is no path that could have changed it anyway.
      await expect(
        ctx.db.query(
          `UPDATE journal_entries SET narration = 'edited' WHERE reference = $1`,
          [reference],
        ),
      ).rejects.toMatchObject({ code: 'LGR03' });

      await assertLedgerIsSound(ctx);
    });
  });
});
