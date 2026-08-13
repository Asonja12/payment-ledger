# The ledger, in detail

This document explains the accounting model: what the accounts are, what each flow posts, and why the design refuses certain shortcuts that look reasonable.

---

## 1. Why not a balance column

The obvious wallet design is one row per user with a `balance` integer, updated on every operation.

It fails in four ways that matter:

1. **No history.** "Why is this ₦12,340?" has no answer beyond replaying application logs, which are not transactional and are not retained forever.
2. **No self-check.** If the number is wrong, nothing detects it. There is no second source to compare against.
3. **Money appears and disappears.** A credit to one wallet with no corresponding debit somewhere is a wallet that was funded from nothing. With a single column, nothing prevents that.
4. **No place for value in transit.** A withdrawal that has left the wallet but not yet reached the bank is neither the user's spendable money nor gone. A single column has nowhere to put it, so implementations invent a `reserved_balance` column and then have two numbers that can disagree.

Double entry fixes all four with one rule: **every event moves value between at least two accounts, and the total moved out equals the total moved in.**

---

## 2. Accounts and normal balances

Five account types, following standard accounting:

| Type | Increases on | Represents |
|------|--------------|------------|
| `ASSET` | DEBIT | What the platform holds — cash at the PSP |
| `LIABILITY` | CREDIT | What the platform owes — **user wallets** |
| `EQUITY` | CREDIT | Owner capital, opening balances |
| `REVENUE` | CREDIT | Fees the platform earns |
| `EXPENSE` | DEBIT | Fees the platform pays |

`normal_balance` is a **generated column** derived from `type`, so it can never contradict it.

Balances are stored *signed in the account's normal direction*, so a wallet's balance reads as the positive amount owed to the user rather than as a negative number that every caller has to remember to flip.

### A user wallet is a liability

This is the single most important modelling decision here.

When a user funds their wallet with ₦10,000, the platform gains ₦10,000 of **cash** (an asset, at the PSP) and simultaneously incurs ₦10,000 of **obligation** to that user (a liability). The wallet balance is the obligation, not the cash.

Model the wallet as an asset and the books say the platform owns its users' money. The balance sheet then looks healthy while the business is insolvent, and the error is invisible because nothing cross-checks it.

### The seeded chart of accounts

```
ASSET      system:asset:psp:paystack:NGN         cash held at Paystack
ASSET      system:asset:psp:flutterwave:NGN      cash held at Flutterwave
LIABILITY  wallet:<uuid>                         one per user wallet
LIABILITY  system:liability:payouts_pending:NGN  value in flight to a bank
REVENUE    system:revenue:fees:NGN               what we keep
EXPENSE    system:expense:psp_fees:NGN           what the PSP charges us
EQUITY     system:equity:opening_balances:NGN    opening balances, adjustments
```

`allows_negative_balance` is **false** for wallets — that is what makes the overdraft check apply to them. It is **true** for the PSP settlement and P&L accounts, because a revenue account legitimately goes negative under net refunds, and blocking a settlement because an internal float dipped turns an accounting question into an outage.

It is deliberately **false** for `payouts_pending`: a negative balance there can only mean a payout settled twice, which is exactly the bug worth failing loudly on.

---

## 3. The flows, as T-accounts

All amounts in kobo. `Dr` is the left column, `Cr` the right.

### Funding — ₦10,000 via Paystack

Posted only when a **verified** `charge.success` webhook arrives. Not on the checkout redirect: trusting a redirect would let anyone credit themselves by replaying a URL.

```
system:asset:psp:paystack:NGN        wallet:ada
┌──────────────┬──────────────┐      ┌──────────────┬──────────────┐
│ Dr 1,000,000 │              │      │              │ Cr 1,000,000 │
└──────────────┴──────────────┘      └──────────────┴──────────────┘
   cash we now hold                     obligation we now owe
```

Both sides grow. The platform holds more cash *and* owes more. Net equity unchanged — correct, because funding a wallet earns nothing.

### Transfer — ₦2,000 from Ada to Grace, ₦40 fee

One entry, three legs. Atomic by construction: there is no interval in which the money has left Ada and not arrived with Grace.

```
wallet:ada                           wallet:grace
┌──────────────┬──────────────┐      ┌──────────────┬──────────────┐
│ Dr   204,000 │              │      │              │ Cr   200,000 │
└──────────────┴──────────────┘      └──────────────┴──────────────┘

system:revenue:fees:NGN
┌──────────────┬──────────────┐       Dr total = 204,000
│              │ Cr     4,000 │       Cr total = 204,000  ✓
└──────────────┴──────────────┘
```

Note the fee leg is only posted when the fee is non-zero — the ledger rejects zero-amount lines, and rightly so.

### Withdrawal — ₦5,000 out, ₦25 fee

A payout leaves the platform and the bank decides the outcome later. Three states, all explicit.

**Step 1 — reserve** (synchronous, before the provider is called):

```
wallet:ada                           system:liability:payouts_pending:NGN
┌──────────────┬──────────────┐      ┌──────────────┬──────────────┐
│ Dr   502,500 │              │      │              │ Cr   502,500 │
└──────────────┴──────────────┘      └──────────────┴──────────────┘
```

The value moves from "owed to Ada, spendable" to "owed, but committed to a payout". It has left the spendable balance, so Ada cannot spend it twice while the payout is queued — and it has not left the balance sheet, because the platform still owes it until the bank confirms.

This is what replaces a `reserved_balance` column. There is only ever one number per account.

**Step 2a — settle** (on `transfer.success`):

```
system:liability:payouts_pending      system:asset:psp:paystack:NGN
┌──────────────┬──────────────┐      ┌──────────────┬──────────────┐
│ Dr   502,500 │              │      │              │ Cr   500,000 │
└──────────────┴──────────────┘      └──────────────┴──────────────┘
                                        cash genuinely left
system:revenue:fees:NGN
┌──────────────┬──────────────┐       Dr total = 502,500
│              │ Cr     2,500 │       Cr total = 502,500  ✓
└──────────────┴──────────────┘
```

The obligation is discharged, cash leaves, and only now does the fee become revenue.

**Step 2b — reverse** (on `transfer.failed`):

```
system:liability:payouts_pending      wallet:ada
┌──────────────┬──────────────┐      ┌──────────────┬──────────────┐
│ Dr   502,500 │              │      │              │ Cr   502,500 │
└──────────────┴──────────────┘      └──────────────┴──────────────┘
```

The **full** amount returns, fee included. The platform does not keep a fee for a transfer that never happened, and the ledger makes that policy visible rather than hiding it in a refund code path.

---

## 4. Corrections

Posted history is never edited. A `BEFORE UPDATE OR DELETE` trigger raises `LGR03` on both `journal_entries` and `ledger_lines` — not to fix a typo, not to clean up test data.

A wrong entry is corrected by posting its **mirror**, with `reverses_entry_id` pointing back at the original:

```
original                             reversal
DR  wallet:ada      25,000           DR  system:asset…   25,000
CR  system:asset…   25,000           CR  wallet:ada      25,000
```

Both remain visible. The audit trail shows the mistake *and* the correction, which is the property an auditor actually cares about. Deleting the original would leave a balance that no longer matches any explicable sequence of events.

---

## 5. Concurrency

The naive overdraft check:

```ts
const balance = await getBalance(walletId);   // reads 1000
if (balance < amount) throw new InsufficientFunds();
await postEntry(...);                          // writes
```

Two concurrent withdrawals of 1000 against a balance of 1000 both read 1000, both pass, both post. The wallet ends at -1000. This is a TOCTOU race and it is the single most common way a wallet service loses money.

This service has **no application-side balance read** on the spending path. Instead, `ledger_apply_line_to_balance` (a `BEFORE INSERT` trigger) does:

```sql
UPDATE account_balances
   SET balance = balance + v_delta, ...
 WHERE account_id = NEW.account_id
RETURNING balance INTO v_balance;

IF v_balance < 0 AND NOT v_allows_negative THEN
  RAISE EXCEPTION ... USING ERRCODE = 'LGR01';
END IF;
```

The `UPDATE` takes an exclusive row lock. The second transaction **blocks** until the first commits, then re-evaluates against the true post-spend balance and fails. Correct without `SERIALIZABLE`, without advisory locks, without retries.

`test/transfers.spec.ts` fires ten concurrent transfers at a balance covering four: four return `201`, six return `422`, and the wallet lands on exactly zero.

### Deadlock avoidance

Two transfers, A→B and B→A, running at once would each lock two `account_balances` rows. In caller order, one locks A then B while the other locks B then A — a cycle.

`LedgerService.postEntry` sorts lines by `account_id` before inserting, giving every transaction the same lock acquisition order. The caller's intended display order is preserved separately in the `sequence` column.

---

## 6. Proving it

Two queries verify the whole system.

**Trial balance** — the classic proof. Summed across every account, debits equal credits:

```sql
SELECT SUM(debit_balance), SUM(credit_balance) FROM ledger_trial_balance;
```

An account holding a *contra* balance (negative in its own normal direction — which the opening-balances equity account does once it has funded wallets) is reported in the **opposite** column as its absolute value. Reporting it as a negative in its own column would let the two totals cancel out and read as "balanced at zero", which is how a broken ledger passes its own audit.

**Drift detection** — recomputes every balance from the journal and returns only accounts that disagree with their stored value:

```sql
SELECT * FROM ledger_detect_drift();
```

An empty result is the system asserting it has not diverged. Both are exposed at `GET /v1/ledger/integrity`, folded into `/readyz`, and asserted at the end of every money-moving test.

---

## 7. Reading an entry

```
GET /v1/ledger/entries/TRF_MSRMCMJL_96E8BFB1

DEBIT   wallet:7ec7b4eb…    ₦7,500.00   balance after ₦42,500.00
CREDIT  wallet:da83c95e…    ₦7,500.00   balance after ₦32,500.00
```

`balance_after` is written by the balance trigger at insert time, so a statement renders without replaying an account's entire history — and it doubles as a tamper-evidence trail, since a corrupted balance would no longer match the sequence of snapshots leading to it.

---

## 8. Correcting a mistake

The ledger has no edit and no delete, so "undo" has exactly one shape: post the mirror.

```
GET /v1/ledger/entries/TRF_MSRMCMJL_96E8BFB1
DEBIT   wallet:7ec7b4eb…    ₦7,500.00
CREDIT  wallet:da83c95e…    ₦7,500.00

POST /v1/admin/entries/TRF_MSRMCMJL_96E8BFB1/reverse
  { "reason": "Sent to the wrong recipient, SUP-3120" }

GET /v1/ledger/entries/TRF_MSRMCMJL_96E8BFB1#REVERSAL
DEBIT   wallet:da83c95e…    ₦7,500.00
CREDIT  wallet:7ec7b4eb…    ₦7,500.00     reverses_entry_id → the original
```

Both entries exist afterwards. The balances are back where they started, and the history shows the mistake *and* the correction — which is the entire difference between a ledger and a spreadsheet with an undo button.

Three properties fall out of doing it this way:

**The reversal is an ordinary posting**, so it obeys every rule an ordinary posting obeys. Reversing a credit the recipient has already spent hits the overdraft check and fails with `INSUFFICIENT_FUNDS`. That is correct: recovering money someone no longer has is a collections problem, and a reversal endpoint that could push a customer wallet negative would be a way to do collections by accident.

**The reversal reference is derived**, not generated — `<original>#REVERSAL`. A double-clicked reversal collides with the `UNIQUE` index on `journal_entries.reference` and returns `409`, rather than refunding twice. The same trick carries the withdrawal lifecycle (`#SETTLE`, `#REVERSE`), where the caller is a provider that redelivers.

**The trial balance is unaffected.** A reversal adds equal debits and credits, so the proof in section 6 still holds by construction — a correction cannot break the books, which is what makes it safe to do under pressure.

### Why not just flip the status

Setting `transaction.status = 'FAILED'` after money has moved leaves the ledger showing a completed movement and the application showing a failure. There is now no answer to "how much does this wallet hold" that both sources agree on, and no way to tell which one lied. The database enforces the point directly: `journal_entries` and `ledger_lines` reject `UPDATE` and `DELETE` with `LGR03`, and the lifecycle triggers from migration 0004 refuse to walk a `SUCCEEDED` payout back to a state that would let it settle again.
