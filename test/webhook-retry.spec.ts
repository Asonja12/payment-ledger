import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WebhookRetryWorker } from '../src/webhooks/webhook-retry.worker';
import {
  createTestApp,
  expireWebhookBackoff,
  makeAdmin,
  paystackSignature,
  registerUser,
  walletBalance,
  assertLedgerIsSound,
  type TestContext,
  type TestUser,
} from './support/test-app';

/**
 * Regression suite for the most expensive bug this codebase had.
 *
 * The original dedupe keyed on "have I seen this event id". An event that
 * failed once was therefore answered 200 on every redelivery and never
 * processed again: a customer whose `charge.success` hit a transient error was
 * never credited, and the provider stopped retrying because we kept telling it
 * everything was fine. The money was gone with no error anywhere.
 *
 * These tests pin down the corrected contract:
 *   * a failure leaves the event retryable, not "handled"
 *   * a redelivery after a failure actually reprocesses
 *   * repeated failure dead-letters rather than retrying forever
 *   * an event that succeeded is never reprocessed, however many times it
 *     arrives
 */
describe('webhook failure, retry and dead-lettering', () => {
  let ctx: TestContext;
  let user: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp({ WEBHOOK_MAX_ATTEMPTS: '3' });
    user = await registerUser(ctx);
    await makeAdmin(ctx, user.id);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const sendPaystack = (payload: unknown) => {
    const raw = JSON.stringify(payload);
    return ctx
      .http()
      .post('/v1/webhooks/paystack')
      .set('x-paystack-signature', paystackSignature(raw))
      .set('content-type', 'application/json')
      .send(raw);
  };

  const chargePayload = (id: number, reference: string, amount: number) => ({
    event: 'charge.success',
    data: { id, reference, amount, currency: 'NGN', status: 'success' },
  });

  const eventStatus = async (eventId: string) => {
    const { rows } = await ctx.db.query<{
      status: string;
      attempts: number;
      deliveries: number;
      error: string | null;
      next_attempt_at: Date | null;
    }>(
      `SELECT status, attempts, deliveries, error, next_attempt_at
         FROM webhook_events WHERE event_id = $1`,
      [eventId],
    );
    return rows[0];
  };

  /**
   * Creates a funding intent directly, with a reference chosen by the test.
   *
   * This models the real race it is named after: the provider's webhook beating
   * our own commit of the intent row. Going through the API would generate its
   * own reference, which is precisely the thing under test here.
   */
  const createIntent = async (reference: string, amount: number) => {
    const { rows } = await ctx.db.query<{ id: string; account_id: string }>(
      'SELECT id, account_id FROM wallets WHERE id = $1',
      [user.walletId],
    );

    await ctx.db.query(
      `INSERT INTO payment_intents
         (reference, user_id, wallet_id, amount, currency, provider)
       VALUES ($1, $2, $3, $4, 'NGN', 'paystack')`,
      [reference, user.id, rows[0].id, String(amount)],
    );
  };

  it('leaves an unmatched event FAILED and tells the provider it failed', async () => {
    const reference = 'FND_RACE_NOT_YET_COMMITTED';

    // 500, not 200: the provider must be told to retry. Answering 200 here is
    // exactly how the original bug lost money silently.
    await sendPaystack(chargePayload(900_001, reference, 120_000)).expect(500);

    const event = await eventStatus('charge.success:900001');
    expect(event.status).toBe('FAILED');
    expect(event.attempts).toBe(1);
    expect(event.error).toContain('FND_RACE_NOT_YET_COMMITTED');
    // A backoff was scheduled, so the worker will come back to it.
    expect(event.next_attempt_at).not.toBeNull();
  });

  it('reprocesses on redelivery once the cause is fixed, and credits exactly once', async () => {
    const reference = 'FND_RACE_NOT_YET_COMMITTED';
    const before = await walletBalance(ctx, user.walletId);

    // The intent lands — the race resolves.
    await createIntent(reference, 120_000);

    // The provider redelivers, as it always does. Under the old design this
    // returned DUPLICATE and the customer was never credited.
    const redelivery = await sendPaystack(
      chargePayload(900_001, reference, 120_000),
    ).expect(200);

    expect(redelivery.body.outcome).toBe('PROCESSED');
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 120_000);

    const event = await eventStatus('charge.success:900001');
    expect(event.status).toBe('PROCESSED');
    expect(event.attempts).toBe(2);

    // And a *third* delivery of the now-successful event changes nothing.
    const third = await sendPaystack(
      chargePayload(900_001, reference, 120_000),
    ).expect(200);
    expect(third.body.outcome).toBe('DUPLICATE');
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 120_000);

    await assertLedgerIsSound(ctx);
  });

  it('drives a failed event forward from the retry worker without a redelivery', async () => {
    const reference = 'FND_WORKER_HEALS_THIS';

    await sendPaystack(chargePayload(900_002, reference, 75_000)).expect(500);
    expect((await eventStatus('charge.success:900002')).status).toBe('FAILED');

    const before = await walletBalance(ctx, user.walletId);
    await createIntent(reference, 75_000);

    // The provider has given up; recovery must not depend on it.
    await expireWebhookBackoff(ctx, 'charge.success:900002');
    const result = await ctx.app.get(WebhookRetryWorker).tick();

    expect(result.attempted).toBe(1);
    expect(result.succeeded).toBe(1);
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 75_000);
    expect((await eventStatus('charge.success:900002')).status).toBe('PROCESSED');

    await assertLedgerIsSound(ctx);
  });

  it('does not retry an event whose backoff has not elapsed', async () => {
    await sendPaystack(chargePayload(900_003, 'FND_STILL_BACKING_OFF', 10_000)).expect(500);

    // No `expireWebhookBackoff` — the event is FAILED but not yet due.
    const result = await ctx.app.get(WebhookRetryWorker).tick();
    expect(result.attempted).toBe(0);
  });

  it('dead-letters after the configured attempt limit instead of retrying forever', async () => {
    const eventId = 'charge.success:900004';

    // Attempt 1, live delivery.
    await sendPaystack(chargePayload(900_004, 'FND_NEVER_EXISTS', 10_000)).expect(500);
    expect((await eventStatus(eventId)).attempts).toBe(1);

    // Attempts 2 and 3, from the worker. WEBHOOK_MAX_ATTEMPTS is 3.
    const worker = ctx.app.get(WebhookRetryWorker);

    await expireWebhookBackoff(ctx, eventId);
    await worker.tick();
    expect((await eventStatus(eventId)).status).toBe('FAILED');

    await expireWebhookBackoff(ctx, eventId);
    await worker.tick();

    const dead = await eventStatus(eventId);
    expect(dead.status).toBe('DEAD_LETTER');
    expect(dead.attempts).toBe(3);
    // Nothing left to fire: a dead letter waits for a human, it does not spin.
    expect(dead.next_attempt_at).toBeNull();

    // ...and the worker leaves it alone from here.
    expect((await worker.tick()).attempted).toBe(0);
  });

  it('answers a redelivery of a dead-lettered event without reprocessing it', async () => {
    const response = await sendPaystack(
      chargePayload(900_004, 'FND_NEVER_EXISTS', 10_000),
    ).expect(200);

    expect(response.body.outcome).toBe('DEAD_LETTER');
    expect((await eventStatus('charge.success:900004')).attempts).toBe(3);
  });

  it('lets an admin replay a dead-lettered event once the cause is fixed', async () => {
    const before = await walletBalance(ctx, user.walletId);
    await createIntent('FND_NEVER_EXISTS', 10_000);

    const { rows } = await ctx.db.query<{ id: string }>(
      `SELECT id FROM webhook_events WHERE event_id = 'charge.success:900004'`,
    );

    const response = await ctx
      .http()
      .post(`/v1/admin/webhooks/${rows[0].id}/replay`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'Intent was created late; ticket SUP-1001' })
      .expect(201);

    expect(response.body.data.outcome).toBe('PROCESSED');
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 10_000);

    // The replay itself is on the record.
    const { rows: audit } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE event = 'webhook.replayed'`,
    );
    expect(Number(audit[0].n)).toBe(1);

    await assertLedgerIsSound(ctx);
  });

  it('credits only once when the same event is delivered concurrently', async () => {
    const reference = 'FND_CONCURRENT_DELIVERY';
    await createIntent(reference, 300_000);
    const before = await walletBalance(ctx, user.walletId);

    const payload = chargePayload(900_005, reference, 300_000);

    // Six simultaneous deliveries of one event — a provider retry storm, or a
    // load balancer fanning one delivery across instances.
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => sendPaystack(payload)),
    );

    const processed = responses.filter(
      (r) => r.status === 200 && r.body.outcome === 'PROCESSED',
    );

    expect(processed).toHaveLength(1);
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 300_000);

    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM journal_entries WHERE reference = $1`,
      [reference],
    );
    expect(Number(rows[0].n)).toBe(1);

    await assertLedgerIsSound(ctx);
  });

  it('recovers an event stranded PROCESSING by a crashed handler', async () => {
    const reference = 'FND_STRANDED_CLAIM';
    await createIntent(reference, 45_000);
    const before = await walletBalance(ctx, user.walletId);

    /**
     * Simulates the process dying mid-handler: the claim row exists and says
     * PROCESSING, but nothing is running. Without a lease this event would be
     * stuck forever and every redelivery would be told it was in flight.
     */
    await ctx.db.query(
      `INSERT INTO webhook_events
         (provider, event_id, event_type, reference, payload, status,
          attempts, processing_started_at)
       VALUES ('paystack', 'charge.success:900006', 'charge.success', $1,
               $2::jsonb, 'PROCESSING', 1, now() - interval '10 minutes')`,
      [reference, JSON.stringify(chargePayload(900_006, reference, 45_000))],
    );

    const response = await sendPaystack(
      chargePayload(900_006, reference, 45_000),
    ).expect(200);

    expect(response.body.outcome).toBe('PROCESSED');
    expect(await walletBalance(ctx, user.walletId)).toBe(before + 45_000);
    await assertLedgerIsSound(ctx);
  });

  it('refuses a redelivery while a claim is genuinely still in flight', async () => {
    await ctx.db.query(
      `INSERT INTO webhook_events
         (provider, event_id, event_type, reference, payload, status,
          attempts, processing_started_at)
       VALUES ('paystack', 'charge.success:900007', 'charge.success',
               'FND_IN_FLIGHT', '{}'::jsonb, 'PROCESSING', 1, now())`,
    );

    const response = await sendPaystack(
      chargePayload(900_007, 'FND_IN_FLIGHT', 1_000),
    ).expect(200);

    // Fresh lease, so this really is concurrent work rather than a crash.
    expect(response.body.outcome).toBe('IN_FLIGHT');
  });

  it('never records anything for an event that fails signature verification', async () => {
    const before = await ctx.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM webhook_events',
    );

    await ctx
      .http()
      .post('/v1/webhooks/paystack')
      .set('x-paystack-signature', randomUUID())
      .set('content-type', 'application/json')
      .send(JSON.stringify(chargePayload(999_999, 'FND_FORGED', 999_999_999)))
      .expect(401);

    const after = await ctx.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM webhook_events',
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);

    // The rejection is still audited — that is the record of an attempt.
    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE event = 'webhook.rejected'`,
    );
    expect(Number(rows[0].n)).toBeGreaterThan(0);
  });
});
