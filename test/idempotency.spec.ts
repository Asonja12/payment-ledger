import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashRequest } from '../src/idempotency/idempotency.service';
import {
  assertLedgerIsSound,
  createTestApp,
  creditWallet,
  registerUser,
  walletBalance,
  type TestContext,
  type TestUser,
} from './support/test-app';

describe('idempotency', () => {
  let ctx: TestContext;
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    alice = await registerUser(ctx);
    bob = await registerUser(ctx);
    await creditWallet(ctx, alice.walletId, 5_000_000);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const transfer = (body: object, key: string, user: TestUser = alice) =>
    ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(body);

  describe('request hashing', () => {
    it('treats key order as irrelevant', () => {
      expect(hashRequest({ a: 1, b: 2 })).toBe(hashRequest({ b: 2, a: 1 }));
    });

    it('distinguishes different values', () => {
      expect(hashRequest({ amount: 100 })).not.toBe(hashRequest({ amount: 101 }));
    });

    it('distinguishes nested differences', () => {
      expect(hashRequest({ a: { b: 1 } })).not.toBe(hashRequest({ a: { b: 2 } }));
    });

    it('treats an absent key and an undefined key as the same request', () => {
      expect(hashRequest({ a: 1, b: undefined })).toBe(hashRequest({ a: 1 }));
    });
  });

  describe('replay behaviour', () => {
    it('executes once and replays the stored response thereafter', async () => {
      const key = randomUUID();
      const body = { recipientWalletId: bob.walletId, amount: 100_000 };

      const before = await walletBalance(ctx, alice.walletId);

      const first = await transfer(body, key).expect(201);
      expect(first.headers['idempotent-replayed']).toBe('false');

      const afterFirst = await walletBalance(ctx, alice.walletId);
      expect(afterFirst).toBe(before - 100_000);

      const second = await transfer(body, key).expect(201);
      const third = await transfer(body, key).expect(201);

      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(third.headers['idempotent-replayed']).toBe('true');

      // Byte-identical to the original response.
      expect(second.body.data.reference).toBe(first.body.data.reference);
      expect(third.body.data).toEqual(first.body.data);

      // And, crucially, the money moved exactly once.
      expect(await walletBalance(ctx, alice.walletId)).toBe(afterFirst);

      const { rows } = await ctx.db.query<{ n: string }>(
        'SELECT count(*) AS n FROM journal_entries WHERE reference = $1',
        [first.body.data.reference],
      );
      expect(Number(rows[0].n)).toBe(1);

      await assertLedgerIsSound(ctx);
    });

    it('rejects the same key used with a different body', async () => {
      const key = randomUUID();

      await transfer({ recipientWalletId: bob.walletId, amount: 50_000 }, key).expect(201);

      const response = await transfer(
        { recipientWalletId: bob.walletId, amount: 999_999 },
        key,
      ).expect(422);

      expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('scopes keys per user, so two users cannot collide', async () => {
      const sharedKey = randomUUID();
      await creditWallet(ctx, bob.walletId, 500_000);

      const first = await transfer(
        { recipientWalletId: bob.walletId, amount: 20_000 },
        sharedKey,
        alice,
      ).expect(201);

      // Bob reuses the same key string for a different transfer of his own.
      const second = await transfer(
        { recipientWalletId: alice.walletId, amount: 30_000 },
        sharedKey,
        bob,
      ).expect(201);

      expect(second.body.data.reference).not.toBe(first.body.data.reference);
      expect(second.headers['idempotent-replayed']).toBe('false');
    });

    it('scopes keys per endpoint', async () => {
      const sharedKey = randomUUID();

      await transfer({ recipientWalletId: bob.walletId, amount: 10_000 }, sharedKey)
        .expect(201);

      // Same key on a different endpoint is a different logical request.
      await ctx
        .http()
        .post('/v1/funding')
        .set('Authorization', `Bearer ${alice.token}`)
        .set('Idempotency-Key', sharedKey)
        .send({ amount: 100_000 })
        .expect(201);
    });

    it('releases the key when the operation fails, so a corrected retry works', async () => {
      const key = randomUUID();

      // Fails: far more than the balance.
      await transfer({ recipientWalletId: bob.walletId, amount: 500_000_000 }, key)
        .expect(422);

      // The same key must now be usable — nothing was committed, so holding it
      // would strand the caller behind a permanent conflict.
      const retry = await transfer(
        { recipientWalletId: bob.walletId, amount: 5_000 },
        key,
      ).expect(201);

      expect(retry.headers['idempotent-replayed']).toBe('false');
    });

    it('collapses a double-submitted request into one execution', async () => {
      const key = randomUUID();
      const body = { recipientWalletId: bob.walletId, amount: 25_000 };

      const before = await walletBalance(ctx, alice.walletId);

      // The double-tapped "Send" button: two identical requests in flight at
      // once. Exactly one INSERT can win the unique index.
      const results = await Promise.allSettled([
        transfer(body, key),
        transfer(body, key),
        transfer(body, key),
      ]);

      const statuses = results.map((r) =>
        r.status === 'fulfilled' ? r.value.status : 0,
      );

      // One executes; the others either replay the stored response (201) or
      // are told the original is still running (409). Never a second transfer.
      expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);

      expect(await walletBalance(ctx, alice.walletId)).toBe(before - 25_000);
      await assertLedgerIsSound(ctx);
    });

    it('rejects a key that is too short', async () => {
      const response = await transfer(
        { recipientWalletId: bob.walletId, amount: 1_000 },
        'short',
      ).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('lease takeover after a crash', () => {
    /**
     * The failure mode this covers: a process that dies between claiming a key
     * and completing it. The claim used to be held until the key expired 24
     * hours later, so every retry got a 409 for an operation that had never
     * actually happened — the customer simply could not send that transfer
     * again for a day.
     */
    const expireLease = (key: string) =>
      ctx.db.query(
        `UPDATE idempotency_keys
            SET lease_expires_at = now() - interval '1 second'
          WHERE key = $1 AND status = 'IN_PROGRESS'`,
        [key],
      );

    it('blocks a retry while the original claim is still live', async () => {
      const key = randomUUID();

      // A claim with a fresh lease, as though a request were in flight.
      await ctx.db.query(
        `INSERT INTO idempotency_keys (user_id, scope, key, request_hash)
         VALUES ($1, 'transfers', $2, $3)`,
        [
          alice.id,
          key,
          hashRequest({ recipientWalletId: bob.walletId, amount: 15_000 }),
        ],
      );

      const response = await transfer(
        { recipientWalletId: bob.walletId, amount: 15_000 },
        key,
      ).expect(409);

      expect(response.body.error.code).toBe('IDEMPOTENT_REQUEST_IN_PROGRESS');
    });

    it('lets a retry take over once the lease has lapsed', async () => {
      const key = randomUUID();
      const before = await walletBalance(ctx, alice.walletId);

      await ctx.db.query(
        `INSERT INTO idempotency_keys (user_id, scope, key, request_hash)
         VALUES ($1, 'transfers', $2, $3)`,
        [
          alice.id,
          key,
          hashRequest({ recipientWalletId: bob.walletId, amount: 20_000 }),
        ],
      );
      await expireLease(key);

      // The retry succeeds instead of being stuck behind a 409 for 24 hours.
      await transfer(
        { recipientWalletId: bob.walletId, amount: 20_000 },
        key,
      ).expect(201);

      expect(await walletBalance(ctx, alice.walletId)).toBe(before - 20_000);

      const { rows } = await ctx.db.query<{ attempts: number; status: string }>(
        'SELECT attempts, status FROM idempotency_keys WHERE key = $1',
        [key],
      );
      expect(Number(rows[0].attempts)).toBe(2);
      expect(rows[0].status).toBe('COMPLETED');

      await assertLedgerIsSound(ctx);
    });

    it('never takes over a completed key, however old the lease is', async () => {
      const key = randomUUID();
      const body = { recipientWalletId: bob.walletId, amount: 35_000 };

      await transfer(body, key).expect(201);
      const afterFirst = await walletBalance(ctx, alice.walletId);

      // Age the lease well past expiry. A COMPLETED row must still never be
      // reclaimed — this is the actual double-spend guarantee, and the lease
      // must not weaken it.
      await ctx.db.query(
        `UPDATE idempotency_keys
            SET lease_expires_at = now() - interval '30 days'
          WHERE key = $1`,
        [key],
      );

      const replayed = await transfer(body, key).expect(201);

      expect(replayed.headers['idempotent-replayed']).toBe('true');
      expect(await walletBalance(ctx, alice.walletId)).toBe(afterFirst);
      await assertLedgerIsSound(ctx);
    });

    it('refuses a takeover that carries a different body', async () => {
      const key = randomUUID();

      await ctx.db.query(
        `INSERT INTO idempotency_keys (user_id, scope, key, request_hash)
         VALUES ($1, 'transfers', $2, $3)`,
        [alice.id, key, hashRequest({ recipientWalletId: bob.walletId, amount: 1 })],
      );
      await expireLease(key);

      // A lapsed lease must not become a way to run a *different* transfer
      // under someone else's key.
      const response = await transfer(
        { recipientWalletId: bob.walletId, amount: 999_999 },
        key,
      ).expect(422);

      expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });
  });

  describe('ledger-level idempotency', () => {
    it('rejects a caller-supplied reference that has already been used', async () => {
      const reference = `CUSTOM_${randomUUID()}`;

      await transfer(
        { recipientWalletId: bob.walletId, amount: 10_000, reference },
        randomUUID(),
      ).expect(201);

      // Different Idempotency-Key, same ledger reference: the UNIQUE index on
      // journal_entries.reference is the last line of defence.
      const response = await transfer(
        { recipientWalletId: bob.walletId, amount: 10_000, reference },
        randomUUID(),
      ).expect(409);

      expect(response.body.error.code).toBe('DUPLICATE_REFERENCE');
      await assertLedgerIsSound(ctx);
    });
  });
});
