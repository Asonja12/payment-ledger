import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { InsufficientFundsException } from '../src/common/exceptions';
import { Money } from '../src/common/money';
import { SystemAccount } from '../src/ledger/ledger.types';
import {
  accountBalance,
  assertLedgerIsSound,
  createTestApp,
  creditWallet,
  registerUser,
  walletBalance,
  type TestContext,
} from './support/test-app';

/**
 * These tests target the guarantees the database makes, not the ones the
 * service layer makes. Each one tries to break an invariant by writing SQL
 * directly — bypassing every application check — to prove the constraint holds
 * even when the code above it is wrong or absent.
 */
describe('ledger invariants (enforced by the database)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function accountId(code: string): Promise<string> {
    const { rows } = await ctx.db.query<{ id: string }>(
      'SELECT id FROM accounts WHERE code = $1',
      [code],
    );
    return rows[0].id;
  }

  it('seeds the system chart of accounts with correct normal balances', async () => {
    const { rows } = await ctx.db.query<{
      code: string;
      type: string;
      normal_balance: string;
    }>('SELECT code, type, normal_balance FROM accounts WHERE is_system ORDER BY code');

    const byCode = new Map(rows.map((r) => [r.code, r]));

    expect(byCode.get('system:asset:psp:paystack:NGN')?.normal_balance).toBe('DEBIT');
    expect(byCode.get('system:liability:payouts_pending:NGN')?.normal_balance).toBe('CREDIT');
    expect(byCode.get('system:revenue:fees:NGN')?.normal_balance).toBe('CREDIT');
    expect(byCode.get('system:expense:psp_fees:NGN')?.normal_balance).toBe('DEBIT');
  });

  it('rejects an entry whose debits and credits disagree, at COMMIT', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));

    await expect(
      ctx.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('UNBALANCED_1', 'ADJUSTMENT', 'NGN', 'should not commit')
           RETURNING id`,
        );

        // 1000 debited, only 900 credited. Both inserts succeed individually —
        // the deferred constraint trigger only fires when the transaction
        // tries to commit.
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 0, $2, 'DEBIT', 1000, 'NGN', 0)`,
          [rows[0].id, psp],
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 1, $2, 'CREDIT', 900, 'NGN', 0)`,
          [rows[0].id, equity],
        );
      }),
    ).rejects.toMatchObject({ code: 'LGR02' });

    const { rows } = await ctx.db.query(
      `SELECT 1 FROM journal_entries WHERE reference = 'UNBALANCED_1'`,
    );
    expect(rows).toHaveLength(0);
  });

  it('rejects a single-legged entry', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));

    await expect(
      ctx.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('ONE_LEG', 'ADJUSTMENT', 'NGN', 'half an entry')
           RETURNING id`,
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 0, $2, 'DEBIT', 1000, 'NGN', 0)`,
          [rows[0].id, psp],
        );
      }),
    ).rejects.toMatchObject({ code: 'LGR02' });
  });

  it('rejects an entry with no lines at all', async () => {
    await expect(
      ctx.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('NO_LEGS', 'ADJUSTMENT', 'NGN', 'empty')`,
        );
      }),
    ).rejects.toMatchObject({ code: 'LGR02' });
  });

  it('refuses to let a posted line be updated or deleted', async () => {
    const user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 100_000);

    await expect(
      ctx.db.query('UPDATE ledger_lines SET amount = amount + 1'),
    ).rejects.toMatchObject({ code: 'LGR03' });

    await expect(ctx.db.query('DELETE FROM ledger_lines')).rejects.toMatchObject({
      code: 'LGR03',
    });

    await expect(
      ctx.db.query(`UPDATE journal_entries SET narration = 'tampered'`),
    ).rejects.toMatchObject({ code: 'LGR03' });
  });

  it('refuses to overdraw a wallet even when the application layer is bypassed', async () => {
    const user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 50_000);

    const { rows } = await ctx.db.query<{ account_id: string }>(
      'SELECT account_id FROM wallets WHERE id = $1',
      [user.walletId],
    );
    const equity = await accountId(SystemAccount.openingBalances('NGN'));

    // A perfectly balanced entry that would still take the wallet negative.
    await expect(
      ctx.db.transaction(async (tx) => {
        const { rows: entry } = await tx.query<{ id: string }>(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('OVERDRAW_1', 'ADJUSTMENT', 'NGN', 'balanced but overdrawn')
           RETURNING id`,
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 0, $2, 'DEBIT', 50001, 'NGN', 0)`,
          [entry[0].id, rows[0].account_id],
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 1, $2, 'CREDIT', 50001, 'NGN', 0)`,
          [entry[0].id, equity],
        );
      }),
    ).rejects.toMatchObject({ code: 'LGR01' });

    expect(await walletBalance(ctx, user.walletId)).toBe(50_000);
  });

  it('allows a system clearing account to go negative when configured to', async () => {
    // The PSP settlement account is allowed to, because paying out before a
    // settlement lands is normal and must not block.
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));
    const before = await accountBalance(ctx, SystemAccount.paystackSettlement('NGN'));

    await ctx.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO journal_entries (reference, kind, currency, narration)
         VALUES ('PSP_NEGATIVE', 'ADJUSTMENT', 'NGN', 'settlement timing')
         RETURNING id`,
      );
      await tx.query(
        `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
         VALUES ($1, 0, $2, 'CREDIT', $3, 'NGN', 0)`,
        [rows[0].id, psp, before + 5_000],
      );
      await tx.query(
        `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
         VALUES ($1, 1, $2, 'DEBIT', $3, 'NGN', 0)`,
        [rows[0].id, equity, before + 5_000],
      );
    });

    expect(await accountBalance(ctx, SystemAccount.paystackSettlement('NGN'))).toBe(-5_000);
  });

  it('rejects a line whose currency does not match its account', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));

    await expect(
      ctx.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('WRONG_CCY', 'ADJUSTMENT', 'USD', 'currency mismatch')
           RETURNING id`,
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 0, $2, 'DEBIT', 100, 'USD', 0)`,
          [rows[0].id, psp],
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 1, $2, 'CREDIT', 100, 'USD', 0)`,
          [rows[0].id, equity],
        );
      }),
    ).rejects.toMatchObject({ code: 'LGR04' });
  });

  it('rejects a zero or negative amount', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));

    await expect(
      ctx.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO journal_entries (reference, kind, currency, narration)
           VALUES ('ZERO_AMOUNT', 'ADJUSTMENT', 'NGN', 'zero')
           RETURNING id`,
        );
        await tx.query(
          `INSERT INTO ledger_lines (entry_id, sequence, account_id, direction, amount, currency, balance_after)
           VALUES ($1, 0, $2, 'DEBIT', 0, 'NGN', 0)`,
          [rows[0].id, psp],
        );
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('enforces reference uniqueness, which is the ledger’s own idempotency guard', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));

    const post = () =>
      ctx.db.transaction((tx) =>
        ctx.ledger.postEntry(tx, {
          reference: 'DUPLICATE_REF',
          kind: 'ADJUSTMENT',
          currency: 'NGN',
          narration: 'first',
          lines: [
            { accountId: psp, direction: 'DEBIT', amount: Money.of(1_000, 'NGN') },
            { accountId: equity, direction: 'CREDIT', amount: Money.of(1_000, 'NGN') },
          ],
        }),
      );

    await post();
    await expect(post()).rejects.toMatchObject({ code: 'DUPLICATE_REFERENCE' });

    const { rows } = await ctx.db.query(
      `SELECT 1 FROM journal_entries WHERE reference = 'DUPLICATE_REF'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('stamps balance_after onto each line as it is posted', async () => {
    const user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 30_000);
    await creditWallet(ctx, user.walletId, 20_000);

    const { rows } = await ctx.db.query<{ balance_after: string }>(
      `SELECT l.balance_after
         FROM ledger_lines l
         JOIN wallets w ON w.account_id = l.account_id
        WHERE w.id = $1
        ORDER BY l.created_at, l.id`,
      [user.walletId],
    );

    expect(rows.map((r) => Number(r.balance_after))).toEqual([30_000, 50_000]);
  });

  it('supports entries with more than two legs', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));
    const fees = await accountId(SystemAccount.feeRevenue('NGN'));

    const entry = await ctx.db.transaction((tx) =>
      ctx.ledger.postEntry(tx, {
        reference: 'THREE_LEG',
        kind: 'ADJUSTMENT',
        currency: 'NGN',
        narration: 'split entry',
        lines: [
          { accountId: equity, direction: 'DEBIT', amount: Money.of(10_000, 'NGN') },
          { accountId: psp, direction: 'CREDIT', amount: Money.of(9_500, 'NGN') },
          { accountId: fees, direction: 'CREDIT', amount: Money.of(500, 'NGN') },
        ],
      }),
    );

    expect(entry.lines).toHaveLength(3);
    await assertLedgerIsSound(ctx);
  });

  it('reverses an entry by posting its mirror, leaving the original intact', async () => {
    const user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 80_000);

    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const { rows: walletRows } = await ctx.db.query<{ account_id: string }>(
      'SELECT account_id FROM wallets WHERE id = $1',
      [user.walletId],
    );

    await ctx.db.transaction((tx) =>
      ctx.ledger.postEntry(tx, {
        reference: 'TO_REVERSE',
        kind: 'ADJUSTMENT',
        currency: 'NGN',
        narration: 'mistaken debit',
        lines: [
          {
            accountId: walletRows[0].account_id,
            direction: 'DEBIT',
            amount: Money.of(25_000, 'NGN'),
          },
          { accountId: psp, direction: 'CREDIT', amount: Money.of(25_000, 'NGN') },
        ],
      }),
    );

    expect(await walletBalance(ctx, user.walletId)).toBe(55_000);

    await ctx.db.transaction((tx) =>
      ctx.ledger.reverseEntry(tx, 'TO_REVERSE', 'TO_REVERSE_REV'),
    );

    expect(await walletBalance(ctx, user.walletId)).toBe(80_000);

    // Both entries remain visible — the correction never erases the mistake.
    const original = await ctx.ledger.findEntryByReference(
      ctx.db.executor,
      'TO_REVERSE',
    );
    const reversal = await ctx.ledger.findEntryByReference(
      ctx.db.executor,
      'TO_REVERSE_REV',
    );

    expect(original).toBeDefined();
    expect(reversal?.kind).toBe('REVERSAL');
    await assertLedgerIsSound(ctx);
  });

  it('rejects an unbalanced posting before it reaches the database', async () => {
    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const equity = await accountId(SystemAccount.openingBalances('NGN'));

    await expect(
      ctx.db.transaction((tx) =>
        ctx.ledger.postEntry(tx, {
          reference: 'APP_UNBALANCED',
          kind: 'ADJUSTMENT',
          currency: 'NGN',
          narration: 'caught early',
          lines: [
            { accountId: psp, direction: 'DEBIT', amount: Money.of(1_000, 'NGN') },
            { accountId: equity, direction: 'CREDIT', amount: Money.of(999, 'NGN') },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_INVARIANT_VIOLATION' });
  });

  it('maps an overdraft to InsufficientFundsException through the service layer', async () => {
    const user = await registerUser(ctx);
    await creditWallet(ctx, user.walletId, 1_000);

    const psp = await accountId(SystemAccount.paystackSettlement('NGN'));
    const { rows } = await ctx.db.query<{ account_id: string }>(
      'SELECT account_id FROM wallets WHERE id = $1',
      [user.walletId],
    );

    await expect(
      ctx.db.transaction((tx) =>
        ctx.ledger.postEntry(tx, {
          reference: 'SERVICE_OVERDRAFT',
          kind: 'ADJUSTMENT',
          currency: 'NGN',
          narration: 'too much',
          lines: [
            {
              accountId: rows[0].account_id,
              direction: 'DEBIT',
              amount: Money.of(5_000, 'NGN'),
            },
            { accountId: psp, direction: 'CREDIT', amount: Money.of(5_000, 'NGN') },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(InsufficientFundsException);
  });

  it('keeps the trial balance balanced across every operation in this suite', async () => {
    const trialBalance = await ctx.ledger.trialBalance(ctx.db.executor, 'NGN');

    expect(trialBalance.balanced).toBe(true);
    expect(trialBalance.totalDebits.equals(trialBalance.totalCredits)).toBe(true);
    await assertLedgerIsSound(ctx);
  });
});
