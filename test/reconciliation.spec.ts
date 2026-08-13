import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { Money } from '../src/common/money';
import { FundingService } from '../src/funding/funding.service';
import { ReconciliationService } from '../src/reconciliation/reconciliation.service';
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
 * Reconciliation against the provider.
 *
 * The scenarios here are the ones that cost money in production and are almost
 * never tested: a webhook that is simply never delivered, a provider that
 * disagrees about an amount, and a ledger that has quietly drifted. The
 * distinction that matters throughout is between what the reconciler is allowed
 * to *fix* and what it may only *report*.
 */
describe('reconciliation against the provider', () => {
  let ctx: TestContext;
  let user: TestUser;
  let reconciliation: ReconciliationService;

  beforeAll(async () => {
    ctx = await createTestApp({
      // Everything stale the moment it is written, so the sweep considers it.
      RECONCILIATION_STALE_AFTER_MS: '0',
    });
    user = await registerUser(ctx);
    await makeAdmin(ctx, user.id);
    reconciliation = ctx.app.get(ReconciliationService);
  });

  afterEach(() => {
    ctx.paystack.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  const startFunding = async (amount: number): Promise<string> => {
    const response = await ctx
      .http()
      .post('/v1/funding')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount })
      .expect(201);

    return response.body.data.reference;
  };

  const openDiscrepancies = async (kind?: string) => {
    const { rows } = await ctx.db.query<{
      kind: string;
      severity: string;
      entity_id: string;
      status: string;
      detail: string;
      resolution_entry: string | null;
    }>(
      `SELECT kind, severity, entity_id, status, detail, resolution_entry
         FROM reconciliation_discrepancies
        ${kind ? 'WHERE kind = $1' : ''}
        ORDER BY created_at DESC`,
      kind ? [kind] : [],
    );
    return rows;
  };

  describe('funding', () => {
    it('credits a wallet when the provider settled but no webhook ever arrived', async () => {
      const reference = await startFunding(400_000);
      const before = await walletBalance(ctx, user.walletId);

      // The provider knows about it. We never heard.
      ctx.paystack.chargeLookups.set(reference, {
        status: 'SUCCEEDED',
        amount: Money.of(400_000, 'NGN'),
        currency: 'NGN',
        providerReference: 'PSTK_LOST_WEBHOOK',
      });

      const report = await reconciliation.run('FUNDING');

      expect(report.healed).toBe(1);
      expect(await walletBalance(ctx, user.walletId)).toBe(before + 400_000);

      const [discrepancy] = await openDiscrepancies('MISSING_WEBHOOK');
      expect(discrepancy.entity_id).toBe(reference);
      expect(discrepancy.status).toBe('HEALED');
      // The correction points at the entry it produced, so the fix is as
      // traceable as the thing it fixed.
      expect(discrepancy.resolution_entry).toBe(reference);

      await assertLedgerIsSound(ctx);
    });

    it('credits through the normal path, so a late webhook is still a no-op', async () => {
      const reference = await startFunding(150_000);

      ctx.paystack.chargeLookups.set(reference, {
        status: 'SUCCEEDED',
        amount: Money.of(150_000, 'NGN'),
        currency: 'NGN',
      });

      await reconciliation.run('FUNDING');
      const afterHealing = await walletBalance(ctx, user.walletId);

      // The webhook finally turns up, hours late. It must not credit again:
      // healing went through the same service the webhook uses, so the intent
      // is already SUCCEEDED and the derived ledger reference is already taken.
      const credited = await ctx.db.transaction((tx) =>
        ctx.app.get(FundingService).creditFromCharge(tx, {
          reference,
          provider: 'paystack',
          amount: Money.of(150_000, 'NGN'),
        }),
      );

      expect(credited.credited).toBe(false);
      expect(await walletBalance(ctx, user.walletId)).toBe(afterHealing);
      await assertLedgerIsSound(ctx);
    });

    it('flags an amount mismatch and refuses to credit it', async () => {
      const reference = await startFunding(500_000);
      const before = await walletBalance(ctx, user.walletId);

      // The provider says a different amount settled than we asked for. A
      // sweep is a weaker signal than a live event, so this is reported, never
      // guessed at.
      ctx.paystack.chargeLookups.set(reference, {
        status: 'SUCCEEDED',
        amount: Money.of(50_000, 'NGN'),
        currency: 'NGN',
      });

      const report = await reconciliation.run('FUNDING');

      expect(await walletBalance(ctx, user.walletId)).toBe(before);
      expect(report.healed).toBe(0);

      const [mismatch] = await openDiscrepancies('AMOUNT_MISMATCH');
      expect(mismatch.entity_id).toBe(reference);
      expect(mismatch.severity).toBe('CRITICAL');
      expect(mismatch.status).toBe('OPEN');
    });

    it('flags a currency mismatch and refuses to credit it', async () => {
      const reference = await startFunding(220_000);
      const before = await walletBalance(ctx, user.walletId);

      ctx.paystack.chargeLookups.set(reference, {
        status: 'SUCCEEDED',
        amount: Money.of(220_000, 'USD'),
        currency: 'USD',
      });

      await reconciliation.run('FUNDING');

      expect(await walletBalance(ctx, user.walletId)).toBe(before);
      const [mismatch] = await openDiscrepancies('CURRENCY_MISMATCH');
      expect(mismatch.entity_id).toBe(reference);
      expect(mismatch.status).toBe('OPEN');
    });

    it('marks an intent failed when the provider says the charge failed', async () => {
      const reference = await startFunding(90_000);
      const before = await walletBalance(ctx, user.walletId);

      ctx.paystack.chargeLookups.set(reference, {
        status: 'FAILED',
        failureReason: 'Insufficient funds on card',
      });

      await reconciliation.run('FUNDING');

      expect(await walletBalance(ctx, user.walletId)).toBe(before);

      const { rows } = await ctx.db.query<{ status: string; failure_reason: string }>(
        'SELECT status, failure_reason FROM payment_intents WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('FAILED');
      expect(rows[0].failure_reason).toContain('Insufficient funds');
    });

    it('reports a long-pending intent the provider has never seen', async () => {
      const reference = await startFunding(30_000);

      // No lookup scripted: the provider answers "found: false".
      await reconciliation.run('FUNDING');

      const stale = await openDiscrepancies('STALE_PENDING');
      expect(stale.some((row) => row.entity_id === reference)).toBe(true);
    });

    it('collapses repeated sweeps onto one open discrepancy', async () => {
      const reference = await startFunding(45_000);

      await reconciliation.run('FUNDING');
      await reconciliation.run('FUNDING');
      await reconciliation.run('FUNDING');

      const { rows } = await ctx.db.query<{ n: string }>(
        `SELECT count(*) AS n FROM reconciliation_discrepancies
          WHERE entity_id = $1 AND status = 'OPEN'`,
        [reference],
      );

      // Three sweeps, one row. A reconciler that runs every five minutes must
      // not bury its own findings.
      expect(Number(rows[0].n)).toBe(1);
    });
  });

  describe('payouts', () => {
    it('settles a payout the provider confirms but never sent a webhook for', async () => {
      const spender = await registerUser(ctx);
      await creditWallet(ctx, spender.walletId, 1_000_000);

      const response = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${spender.token}`)
        .set('Idempotency-Key', crypto.randomUUID())
        .send({ amount: 200_000, ...RECIPIENT })
        .expect(202);

      const reference = response.body.data.reference;

      ctx.paystack.payoutLookups.set(reference, {
        status: 'SUCCEEDED',
        providerReference: 'TRF_CONFIRMED',
      });

      const report = await reconciliation.run('PAYOUTS');
      expect(report.healed).toBeGreaterThanOrEqual(1);

      const { rows } = await ctx.db.query<{ status: string }>(
        'SELECT status FROM payouts WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('SUCCEEDED');

      await assertLedgerIsSound(ctx);
    });

    it('returns reserved funds when the provider reports the payout failed', async () => {
      const spender = await registerUser(ctx);
      await creditWallet(ctx, spender.walletId, 1_000_000);

      const response = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${spender.token}`)
        .set('Idempotency-Key', crypto.randomUUID())
        .send({ amount: 300_000, ...RECIPIENT })
        .expect(202);

      const reference = response.body.data.reference;
      const afterReserve = await walletBalance(ctx, spender.walletId);

      ctx.paystack.payoutLookups.set(reference, {
        status: 'FAILED',
        failureReason: 'Account name mismatch',
      });

      await reconciliation.run('PAYOUTS');

      // The customer is made whole, fee included.
      expect(await walletBalance(ctx, spender.walletId)).toBe(
        afterReserve + 302_500,
      );

      const { rows } = await ctx.db.query<{ status: string }>(
        'SELECT status FROM payouts WHERE reference = $1',
        [reference],
      );
      expect(rows[0].status).toBe('REVERSED');

      await assertLedgerIsSound(ctx);
    });

    it('reports, but does not reverse, a payout the provider has no record of', async () => {
      const spender = await registerUser(ctx);
      await creditWallet(ctx, spender.walletId, 1_000_000);

      const response = await ctx
        .http()
        .post('/v1/withdrawals')
        .set('Authorization', `Bearer ${spender.token}`)
        .set('Idempotency-Key', crypto.randomUUID())
        .send({ amount: 150_000, ...RECIPIENT })
        .expect(202);

      const reference = response.body.data.reference;
      const afterReserve = await walletBalance(ctx, spender.walletId);

      // No lookup scripted — the provider has never heard of it.
      await reconciliation.run('PAYOUTS');

      // Deliberately NOT auto-reversed: "unknown" can also mean read-after-write
      // lag, and reversing a payout that is about to land would credit a
      // customer for money that has genuinely left the building.
      expect(await walletBalance(ctx, spender.walletId)).toBe(afterReserve);

      const unknown = await openDiscrepancies('UNKNOWN_REFERENCE');
      expect(unknown.some((row) => row.entity_id === reference)).toBe(true);
      expect(
        unknown.find((row) => row.entity_id === reference)?.status,
      ).toBe('OPEN');
    });
  });

  describe('the ledger checking itself', () => {
    it('raises BALANCE_RECONCILIATION_ERROR when a stored balance has drifted', async () => {
      const victim = await registerUser(ctx);
      await creditWallet(ctx, victim.walletId, 100_000);

      /**
       * Corrupts a stored balance directly, which nothing in the application
       * can do — `account_balances` is written only by the posting trigger.
       * This is the check proving the system can *detect* corruption rather
       * than merely avoid causing it.
       */
      await ctx.db.query(
        `UPDATE account_balances SET balance = balance + 999
          WHERE account_id = (SELECT account_id FROM wallets WHERE id = $1)`,
        [victim.walletId],
      );

      const report = await reconciliation.run('LEDGER');

      const drift = report.discrepancies.filter(
        (d) => d.kind === 'BALANCE_RECONCILIATION_ERROR',
      );
      expect(drift.length).toBeGreaterThanOrEqual(1);
      expect(drift[0].severity).toBe('CRITICAL');

      // Critically, the reconciler does *not* quietly correct it. Silently
      // rewriting a balance would destroy the only evidence that something is
      // wrong.
      const { rows } = await ctx.db.query<{ balance: string }>(
        `SELECT b.balance FROM account_balances b
           JOIN wallets w ON w.account_id = b.account_id
          WHERE w.id = $1`,
        [victim.walletId],
      );
      expect(Number(rows[0].balance)).toBe(100_999);

      // Put it back so the shared ledger assertions still hold afterwards.
      await ctx.db.query(
        `UPDATE account_balances SET balance = balance - 999
          WHERE account_id = (SELECT account_id FROM wallets WHERE id = $1)`,
        [victim.walletId],
      );
    });

    it('reports a clean ledger as clean', async () => {
      const report = await reconciliation.run('LEDGER');
      expect(
        report.discrepancies.filter(
          (d) => d.kind === 'BALANCE_RECONCILIATION_ERROR',
        ),
      ).toHaveLength(0);
      await assertLedgerIsSound(ctx);
    });
  });

  describe('operator surface', () => {
    it('lists open findings, most severe first', async () => {
      const response = await ctx
        .http()
        .get('/v1/admin/discrepancies')
        .set('Authorization', `Bearer ${user.token}`)
        .expect(200);

      const rows = response.body.data.discrepancies;
      expect(rows.length).toBeGreaterThan(0);

      const severities = rows.map((row: { severity: string }) => row.severity);
      const rank = { CRITICAL: 0, WARNING: 1, INFO: 2 } as const;
      const ranks = severities.map(
        (s: keyof typeof rank) => rank[s],
      ) as number[];
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    });

    it('closes a finding without touching any financial record', async () => {
      const { rows } = await ctx.db.query<{ id: string }>(
        `SELECT id FROM reconciliation_discrepancies WHERE status = 'OPEN' LIMIT 1`,
      );

      await ctx
        .http()
        .post(`/v1/admin/discrepancies/${rows[0].id}/resolve`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ status: 'RESOLVED', reason: 'Confirmed with provider support' })
        .expect(201);

      const { rows: after } = await ctx.db.query<{
        status: string;
        resolved_by: string;
      }>(
        'SELECT status, resolved_by FROM reconciliation_discrepancies WHERE id = $1',
        [rows[0].id],
      );

      expect(after[0].status).toBe('RESOLVED');
      expect(after[0].resolved_by).toBe(user.id);

      // Resolving twice is a 404, not a silent success.
      await ctx
        .http()
        .post(`/v1/admin/discrepancies/${rows[0].id}/resolve`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ status: 'RESOLVED', reason: 'Confirmed with provider support' })
        .expect(404);
    });

    it('records every run for later inspection', async () => {
      const { rows } = await ctx.db.query<{ n: string }>(
        `SELECT count(*) AS n FROM reconciliation_runs WHERE status = 'COMPLETED'`,
      );
      expect(Number(rows[0].n)).toBeGreaterThan(0);
    });
  });
});
