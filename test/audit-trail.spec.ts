import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { redact } from '../src/audit/audit.service';
import { normaliseRequestId } from '../src/common/request-context';
import {
  assertLedgerIsSound,
  auditTrail,
  createTestApp,
  creditWallet,
  makeAdmin,
  registerUser,
  type TestContext,
  type TestUser,
} from './support/test-app';

const RECIPIENT = {
  bankCode: '058',
  accountNumber: '0123456789',
  accountName: 'Ada Lovelace',
};

/**
 * The audit trail.
 *
 * The property under test throughout is that the trail is *trustworthy*: it
 * commits with the money rather than beside it, it cannot be edited afterwards,
 * and it never becomes a second place where secrets live.
 */
describe('audit trail', () => {
  let ctx: TestContext;
  let sender: TestUser;
  let recipient: TestUser;
  /**
   * A separate admin, so the privilege checks later in this file are testing
   * `sender`'s lack of the role rather than the order these tests happened to
   * run in.
   */
  let operator: TestUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    sender = await registerUser(ctx);
    recipient = await registerUser(ctx);
    operator = await registerUser(ctx);

    await makeAdmin(ctx, operator.id);
    await creditWallet(ctx, sender.walletId, 5_000_000);
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('records registration and wallet creation', async () => {
    const fresh = await registerUser(ctx);

    const userTrail = await auditTrail(ctx, 'user', fresh.id);
    expect(userTrail.map((row) => row.event)).toContain('user.registered');

    const walletTrail = await auditTrail(ctx, 'wallet', fresh.walletId);
    expect(walletTrail.map((row) => row.event)).toContain('wallet.created');
  });

  it('ties a transfer to its actor, its request and the entry it produced', async () => {
    const requestId = `req-${randomUUID()}`;

    const response = await ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${sender.token}`)
      .set('Idempotency-Key', randomUUID())
      .set('x-request-id', requestId)
      .send({ amount: 100_000, recipientWalletId: recipient.walletId })
      .expect(201);

    const reference = response.body.data.reference;

    // The request id comes back, so a client can quote it in a support ticket.
    expect(response.headers['x-request-id']).toBe(requestId);

    const trail = await auditTrail(ctx, 'wallet', sender.walletId);
    const entry = trail.find((row) => row.event === 'transfer.completed');

    expect(entry).toBeDefined();
    expect(entry!.actor_type).toBe('USER');
    expect(entry!.actor_id).toBe(sender.id);
    expect(entry!.request_id).toBe(requestId);
    // Given a transaction id, an engineer can reach the ledger entry it made.
    expect(entry!.entry_reference).toBe(reference);
    expect(entry!.metadata.toWalletId).toBe(recipient.walletId);
  });

  it('answers "what did this one API call actually do"', async () => {
    const requestId = `req-${randomUUID()}`;

    await ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${sender.token}`)
      .set('Idempotency-Key', randomUUID())
      .set('x-request-id', requestId)
      .send({ amount: 25_000, recipientWalletId: recipient.walletId })
      .expect(201);

    const { rows } = await ctx.db.query<{ event: string; entity_type: string }>(
      'SELECT event, entity_type FROM audit_events WHERE request_id = $1',
      [requestId],
    );

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.event)).toContain('transfer.completed');

    // ...and over the API, which is the route that has to win against the
    // more general `/audit/:entityType/:entityId` pattern registered after it.
    const response = await ctx
      .http()
      .get(`/v1/admin/audit/request/${requestId}`)
      .set('Authorization', `Bearer ${operator.token}`)
      .expect(200);

    expect(response.body.data.requestId).toBe(requestId);
    expect(
      response.body.data.events.map((row: { event: string }) => row.event),
    ).toContain('transfer.completed');
  });

  it('generates a request id when the caller does not supply one', async () => {
    const response = await ctx
      .http()
      .get('/v1/wallets/me')
      .set('Authorization', `Bearer ${sender.token}`)
      .expect(200);

    expect(response.headers['x-request-id']).toMatch(/^[\w.:-]{8,128}$/);
  });

  it('refuses to adopt a malformed request id from the caller', async () => {
    const response = await ctx
      .http()
      .get('/v1/wallets/me')
      .set('Authorization', `Bearer ${sender.token}`)
      // Spaces are not in the accepted alphabet, so this is replaced rather
      // than echoed. Node's HTTP client will not transmit a header containing
      // a newline at all, so the injection case is covered directly below.
      .set('x-request-id', 'not a valid id')
      .expect(200);

    expect(response.headers['x-request-id']).not.toBe('not a valid id');
    expect(response.headers['x-request-id']).toMatch(/^[\w.:-]{8,128}$/);
  });

  it('sanitises request ids that would otherwise be injected into logs', () => {
    // The id is echoed into response headers, log lines and audit rows, so it
    // is untrusted input like any other.
    expect(normaliseRequestId('trace\nInjected: evil')).not.toContain('\n');
    expect(normaliseRequestId('x'.repeat(5_000))).toMatch(/^[\w.:-]{8,128}$/);
    expect(normaliseRequestId(undefined)).toMatch(/^[\w.:-]{8,128}$/);
    expect(normaliseRequestId({ nope: true })).toMatch(/^[\w.:-]{8,128}$/);

    // A well-formed id is preserved — otherwise distributed tracing breaks.
    expect(normaliseRequestId('trace-abc.123:9')).toBe('trace-abc.123:9');
  });

  it('rolls the audit row back with the money when a transfer fails', async () => {
    const before = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE event = 'transfer.completed'`,
    );

    // Far more than the balance: the posting fails inside the transaction.
    await ctx
      .http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${sender.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount: 900_000_000, recipientWalletId: recipient.walletId })
      .expect(422);

    const after = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE event = 'transfer.completed'`,
    );

    // No "completed" row for a transfer that did not complete. The audit row
    // shares the transaction with the postings precisely so this holds.
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('never writes a full bank account number into the trail', async () => {
    await creditWallet(ctx, sender.walletId, 1_000_000);

    const response = await ctx
      .http()
      .post('/v1/withdrawals')
      .set('Authorization', `Bearer ${sender.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount: 100_000, ...RECIPIENT })
      .expect(202);

    const trail = await auditTrail(ctx, 'payout', response.body.data.reference);
    const reserved = trail.find((row) => row.event === 'withdrawal.reserved');

    expect(reserved).toBeDefined();
    expect(reserved!.metadata.accountNumber).toBe('******6789');

    // And nowhere else in the table either.
    const { rows } = await ctx.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE metadata::text LIKE '%0123456789%'`,
    );
    expect(Number(rows[0].n)).toBe(0);

    await assertLedgerIsSound(ctx);
  });

  it('redacts secrets rather than storing them', () => {
    const redacted = redact({
      password: 'hunter2',
      // Deliberately not shaped like a real provider key: this fixture only
      // needs to prove the *field name* is redacted, and a realistic-looking
      // live-key prefix in a public repo trips secret scanners for no reason.
      apiKey: 'placeholder-api-key-value',
      authorization: 'Bearer xyz',
      signature: 'deadbeef',
      accountNumber: '0123456789',
      nested: { secret: 'value', amount: 1_000 },
      amount: 5_000,
    }) as Record<string, unknown>;

    expect(redacted.password).toBe('[redacted]');
    expect(redacted.apiKey).toBe('[redacted]');
    expect(redacted.authorization).toBe('[redacted]');
    expect(redacted.signature).toBe('[redacted]');
    expect(redacted.accountNumber).toBe('******6789');
    expect((redacted.nested as Record<string, unknown>).secret).toBe('[redacted]');

    // Anything that is not sensitive survives untouched — a redactor that eats
    // the amounts would make the trail useless.
    expect(redacted.amount).toBe(5_000);
    expect((redacted.nested as Record<string, unknown>).amount).toBe(1_000);
  });

  it('records failed logins without recording the password', async () => {
    await ctx
      .http()
      .post('/v1/auth/login')
      .send({ email: sender.email, password: 'definitely-the-wrong-password' })
      .expect(401);

    const trail = await auditTrail(ctx, 'user', sender.id);
    const failure = trail.find((row) => row.event === 'user.login.failed');

    expect(failure).toBeDefined();
    expect(failure!.metadata.reason).toBe('BAD_PASSWORD');
    expect(JSON.stringify(failure!.metadata)).not.toContain('wrong-password');
  });

  it('records a failed login for an address that does not exist', async () => {
    await ctx
      .http()
      .post('/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'whatever-it-is-here' })
      .expect(401);

    const trail = await auditTrail(ctx, 'email', 'nobody@example.com');
    expect(trail[0]?.event).toBe('user.login.failed');
    expect(trail[0]?.metadata.reason).toBe('NO_SUCH_USER');
  });

  it('is append-only: the database refuses to edit or delete a record', async () => {
    await expect(
      ctx.db.query(`UPDATE audit_events SET event = 'tampered'`),
    ).rejects.toMatchObject({ code: 'LGR03' });

    await expect(ctx.db.query('DELETE FROM audit_events')).rejects.toMatchObject(
      { code: 'LGR03' },
    );
  });

  it('exposes the trail to an admin and to nobody else', async () => {
    await ctx
      .http()
      .get(`/v1/admin/audit/wallet/${sender.walletId}`)
      .set('Authorization', `Bearer ${sender.token}`)
      .expect(403);

    await makeAdmin(ctx, sender.id);

    const response = await ctx
      .http()
      .get(`/v1/admin/audit/wallet/${sender.walletId}`)
      .set('Authorization', `Bearer ${sender.token}`)
      .expect(200);

    expect(response.body.data.events.length).toBeGreaterThan(0);
  });
});
