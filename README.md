# Payment Ledger — a financial transaction engine

A wallet and payments backend built the way money actually has to be handled: a **double-entry accounting ledger**, **idempotent** money movement, **webhook-driven reconciliation** with real payment providers, **atomic** database transactions, an **immutable audit trail**, and **concurrency control that is enforced by PostgreSQL rather than by application code**.

NestJS · TypeScript · PostgreSQL · 159 tests against real database semantics

---

## Why this project exists

Most wallet implementations are a `balance` column and an `UPDATE` statement. That design fails in ways that only show up in production, and it fails quietly: two concurrent withdrawals both see sufficient funds, a duplicated webhook credits twice, a retried request moves money twice, a crashed process leaves money in neither account, and nothing anywhere reports that the numbers no longer add up.

This project is a working answer to the question *"what does it take to build the version that doesn't do that?"*

The core design commitment is that **financial invariants live in the database**. An invariant enforced only by application code is really a convention — it holds on the code paths someone remembered to route through, and quietly stops holding the day a migration script, a support tool, or a new endpoint takes a different path. Here, the rules are triggers and constraints, so they hold for every writer, including a `psql` session at 3am.

```
$ curl localhost:3000/v1/ledger/trial-balance

  wallet:7ec7b4eb…            DR        ₦0.00   CR   ₦42,500.00
  wallet:da83c95e…            DR        ₦0.00   CR   ₦32,500.00
  system:equity:opening…      DR   ₦75,000.00   CR        ₦0.00
  TOTAL                       DR   ₦75,000.00   CR   ₦75,000.00
  balanced: true
```

---

## What this demonstrates

| Area | What is shown here |
|---|---|
| **Financial modelling** | Real double-entry accounting — chart of accounts, journal entries, balanced debit/credit lines, trial balance, compensating reversals. Wallets are LIABILITY accounts, not asset balances |
| **Concurrency control** | Overdraft prevention via row locks acquired inside a database trigger. No read-then-compare anywhere on the spending path. Deadlock avoided by a deterministic lock ordering |
| **Distributed-systems failure handling** | Idempotency keys with leases, webhook claim/retry/dead-letter, provider reconciliation for events that never arrive, and recovery from a process that dies mid-transaction |
| **Data integrity** | Append-only ledger and audit log enforced by triggers; lifecycle state machines enforced in SQL; independent drift detection that recomputes every balance from the journal |
| **Transaction design** | Explicit transaction boundaries; third-party network calls deliberately kept outside them; multi-step money movements that cannot partially commit |
| **Security** | Constant-time webhook signature verification against raw bytes, default-deny authorization, IDOR-safe reads, mass-assignment prevention, immediate privilege revocation, secret redaction in logs |
| **Money handling** | Integer minor units as `bigint` throughout. No floating point touches money at any layer, including the database driver |
| **Testing rigour** | 159 tests against real PostgreSQL semantics, covering concurrency races, duplicate delivery, crashed handlers, and deliberate data corruption |

---

## Run it in 60 seconds

No Docker, no PostgreSQL install, no configuration. The service runs against **PGlite** — real PostgreSQL compiled to WebAssembly, embedded in the process:

```bash
npm install
cp .env.example .env     # set DB_DRIVER=pglite and any JWT_SECRET of 32+ chars
npm run seed             # two demo users with opening balances
npm run start:dev
```

Swagger UI at <http://localhost:3000/docs>. Demo login: `ada@example.com` / `demo-password-2024` (seeded as an admin, so the operator endpoints are explorable).

With real PostgreSQL instead:

```bash
docker compose up --build
```

### Verify the claims rather than taking my word for it

```bash
npm test
```

159 tests, roughly 60 seconds. The database is **not** mocked. Specific things worth reading the assertions for:

```bash
npx vitest run test/transfers.spec.ts      # 10 concurrent transfers, balance covers 4
npx vitest run test/webhook-retry.spec.ts  # failure → retry → dead letter → replay
npx vitest run test/reconciliation.spec.ts # deliberately corrupts a balance, detects it
npx vitest run test/state-machine.spec.ts  # attacks the DB directly with raw SQL
```

---

## What is built

Everything below is implemented and covered by tests. Nothing in this list is a stub.

**Ledger and accounting**
- Chart of accounts with the five account types, generated `normal_balance`, and per-currency system accounts (PSP settlement, payouts clearing, fee revenue, PSP expense, opening equity)
- Journal entries with two or more balanced lines; multi-leg entries (a transfer posts sender, recipient and fee in one entry)
- Maintained running balances written in the same transaction as the lines that move them, plus `balance_after` stamped on every line for statement rendering
- Trial balance and independent drift detection, both exposed over the API and folded into the readiness probe
- Reversals as compensating entries linked back to the original

**Money movement**
- Wallet funding through a provider checkout, credited only on a verified webhook
- Wallet-to-wallet transfers with configurable percentage + flat fees
- Bank withdrawals modelled as a three-state lifecycle (reserve → settle *or* reverse) through a clearing account
- Keyset-paginated wallet statements

**Correctness machinery**
- `Idempotency-Key` on every money-moving endpoint, with request fingerprinting, stored response replay, and lease takeover after a crash
- Six database-enforced invariants (below), each raising a distinct SQLSTATE mapped to a precise HTTP error
- Lifecycle state machines for payouts, payment intents and wallets
- Structured error codes (`INSUFFICIENT_FUNDS`, `WALLET_FROZEN`, `IDEMPOTENCY_KEY_REUSED`, `INVALID_TRANSACTION_STATE`, …) — never raw database errors

**Provider integration**
- Paystack and Flutterwave adapters behind one port, normalising two genuinely different APIs (kobo vs naira, HMAC vs shared secret, event-name vs status-field outcomes)
- Signature verification against raw request bytes, compared in constant time
- Webhook claim/process/dead-letter pipeline with exponential backoff and an admin replay path
- Pull-based reconciliation against provider records, with a typed discrepancy register

**Operations**
- Append-only audit trail with actor, entity, action, IP and request-id correlation
- Request-id propagation via `AsyncLocalStorage`, echoed back on every response
- Admin surface: freeze/unfreeze wallets, post reversals, run reconciliation, triage discrepancies, replay webhooks, read audit trails — all role-guarded and all audited
- Health and readiness probes, the latter reporting degraded if the ledger has drifted

### Where to look

```
src/ledger/            posting engine — every movement goes through postEntry()
src/database/migrations/
  0001_core_schema     tables, indexes, constraints
  0002_ledger_invariants   ← the interesting one: triggers that enforce the accounting
  0004_audit_reconciliation_state   audit log, state machines, discrepancy register
src/webhooks/          claim → process → retry → dead-letter pipeline
src/reconciliation/    provider comparison and drift detection
src/idempotency/       lease-based claim, replay, fingerprinting
src/audit/             append-only trail with redaction
src/admin/             operator endpoints, role guard
test/                  159 tests; start with webhook-retry and reconciliation
docs/LEDGER.md         accounting walkthrough with T-accounts
```

---

## The hard parts

Six problems where the obvious implementation is wrong. These are the parts worth discussing.

### 1. Two concurrent withdrawals must not both succeed

The intuitive implementation reads the balance, compares it to the amount, then inserts. That is a time-of-check-to-time-of-use race: two transactions both read ₦10,000, both conclude ₦8,000 is affordable, and the wallet ends at −₦6,000.

There is **no application-side balance read on the spending path at all**. A `BEFORE INSERT` trigger on `ledger_lines` does:

```sql
UPDATE account_balances
   SET balance = balance + v_delta, ...
 WHERE account_id = NEW.account_id
RETURNING balance INTO v_balance;

IF v_balance < 0 AND NOT v_allows_negative THEN
  RAISE EXCEPTION ... USING ERRCODE = 'LGR01';
END IF;
```

The `UPDATE` takes an exclusive row lock. A second concurrent transaction **blocks** there, then re-evaluates against the true post-spend balance and fails. Correct under `READ COMMITTED`, with no `SERIALIZABLE` retries, no advisory locks and no optimistic-concurrency loop.

Tested directly: ten concurrent transfers against a balance covering four — four succeed, six get `422`, the wallet lands on exactly zero. And eight concurrent withdrawals against a balance covering three.

### 2. A webhook that fails once must not be treated as handled

The obvious dedupe is a unique index on `(provider, event_id)`: if the event has been seen, return `200`. This is subtly catastrophic. Providers redeliver **because** processing failed — so an event that hit a transient database error is answered `200` on every retry and never processed again. The customer is never credited, the provider stops retrying, and no error is raised anywhere.

Dedupe here means **"have I finished with this event"**, not "have I seen it":

| Stored status | A redelivery is… |
|---|---|
| `PROCESSED` / `IGNORED` | a duplicate — no-op, `200` |
| `DEAD_LETTER` | a duplicate — no-op, `200`, awaiting a human |
| `RECEIVED` / `FAILED` | **retryable** — claimed and processed |
| `PROCESSING`, fresh lease | genuinely in flight elsewhere — no-op |
| `PROCESSING`, lease older than 120s | a crashed handler — claimed and processed |

Recording and claiming happen in one `INSERT … ON CONFLICT DO UPDATE … RETURNING`, so the row lock settles the race between two simultaneous deliveries and exactly one caller gets a row back.

Two related decisions fall out. A processing failure always answers **5xx**, never the handler's natural `404` or `422` — providers read 4xx as "permanently rejected, stop retrying", and telling them to give up on an event that would have succeeded moments later is how the money goes missing. And recovery does not depend on the provider retrying at all: failed events carry exponential backoff (~1m, 5m, 25m, 2h, 10h), are drained by a worker, and are dead-lettered rather than retried forever.

### 3. A crashed process must not strand a customer

Two places where a process dying at the wrong moment causes lasting damage, both handled by leases rather than locks:

**Idempotency.** A naive claim is held until the key expires. If the process dies between claiming and completing, every retry gets `409` for an operation that never happened — the customer cannot send that transfer again for 24 hours. The claim is a 90-second lease; a lapsed lease may be taken over, but **only** while the row is `IN_PROGRESS` and **only** when the request body hashes identically. A `COMPLETED` row is never reclaimed at any age, which is what preserves the actual double-spend guarantee.

**Webhook processing.** A handler that dies leaves its row `PROCESSING` forever, and every redelivery is told the work is in flight. The claim is a 120-second lease, so a stale claim is recoverable while a live one is respected. Both cases are tested by simulating the crash directly in SQL.

### 4. Money must never be in neither account

A transfer is one journal entry containing all its legs, inserted inside one transaction. There is no window where the sender is debited and the recipient is not, because both lines are part of the same commit.

Where an operation genuinely cannot be atomic — a withdrawal involves a third party — it is modelled as explicit states rather than pretended away. Funds are debited to a `payouts_pending` clearing account immediately, so they leave the spendable balance at once and cannot be spent twice while the payout is in flight; the bank's answer later moves them to settlement or back to the wallet.

Provider network calls are deliberately kept **outside** database transactions. Holding a transaction open across a third-party call exhausts the connection pool during a provider slowdown, and the transaction-retry wrapper could otherwise re-invoke the closure and initiate a second payout.

### 5. The system must detect its own corruption

`account_balances` is maintained data. If it ever disagreed with the journal, every balance the API reports would be wrong with no indication. `ledger_detect_drift()` recomputes every balance from `ledger_lines` and returns only accounts that disagree — an empty result is the system asserting it has not diverged.

When drift is found it is raised as a `BALANCE_RECONCILIATION_ERROR` and **the number is deliberately left alone**. Quietly correcting it would destroy the only evidence that something outside the posting path wrote to the table. There is a test that corrupts a balance directly in SQL and asserts both that the drift is detected *and* that the corrupt value is still there afterwards.

### 6. A webhook that never arrives must still be recoverable

Webhooks are the one part of the system nobody controls. They get dropped, delayed past the provider's own retry budget, and sent for transactions we have no record of. Waiting for a webhook that is never coming is not a recovery strategy, so reconciliation **pulls** — asking the provider directly about anything un-finalised for too long.

Two rules shape it:

**Heal only in the direction the money already went.** A charge the provider confirms as settled is credited, because the money exists and the customer is owed it. Nothing here ever debits a customer to fix our bookkeeping, and nothing writes a balance directly — every correction is an ordinary posting through the same service a webhook would call, so a webhook arriving hours later is still a no-op.

**Never resolve a disagreement about an amount.** If the provider and the ledger disagree about how much moved, both figures are recorded and the sweep stops. Guessing which is right is how a reconciliation tool turns a discrepancy into a loss.

| Finding | Severity | Action |
|---|---|---|
| `MISSING_WEBHOOK` | warning | **Healed** — credit, settle or reverse from the provider's record |
| `AMOUNT_MISMATCH` | critical | Reported only |
| `CURRENCY_MISMATCH` | critical | Reported only |
| `UNKNOWN_REFERENCE` | warning | Reported only — an "unknown" payout may still be about to land |
| `STALE_PENDING` | warning | Reported only |
| `PROVIDER_NOT_CONFIRMED` | critical | Reported only |
| `BALANCE_RECONCILIATION_ERROR` | critical | Reported only — never silently corrected |

---

## The accounting model

A single `balance` column answers "how much is there?" but never "why?", and when those two disagree there is no way to tell which is correct. Double entry makes the balance a *derived* fact, reconstructible from history, and makes imbalance detectable rather than silent.

A user's wallet is a **LIABILITY** account. The money is not the platform's — it is owed to the user. Getting this backwards is how a wallet ledger reports a healthy balance sheet while being insolvent.

Amounts in kobo. `system:*` are platform accounts, `wallet:*` are user accounts.

**Fund a wallet** — ₦10,000 arrives via Paystack:

```
DR  system:asset:psp:paystack:NGN   1000000   ← we now hold this at the PSP
CR  wallet:<user>                   1000000   ← we now owe it to the user
```

**Transfer** — ₦2,000 from A to B, ₦40 fee. One entry, three legs:

```
DR  wallet:A                         204000
CR  wallet:B                         200000
CR  system:revenue:fees:NGN            4000
```

**Withdraw** — ₦5,000 out, ₦25 fee. Three states, because the bank decides the outcome minutes or hours later:

```
1. reserve  (immediately, synchronously)
   DR  wallet:A                            502500
   CR  system:liability:payouts_pending     502500

2a. settle  (on transfer.success webhook)
   DR  system:liability:payouts_pending     502500
   CR  system:asset:psp:paystack:NGN        500000
   CR  system:revenue:fees:NGN                2500

2b. reverse (on transfer.failed webhook)
   DR  system:liability:payouts_pending     502500
   CR  wallet:A                             502500   ← fee returned too
```

`payouts_pending` is configured to forbid a negative balance, so settling or reversing the same payout twice fails loudly at the database rather than quietly paying someone twice.

Full walkthrough with T-accounts, including how corrections work: [`docs/LEDGER.md`](docs/LEDGER.md).

---

## What the database guarantees

These live in [`0002_ledger_invariants.sql`](src/database/migrations/0002_ledger_invariants.sql) and [`0004_audit_reconciliation_state.sql`](src/database/migrations/0004_audit_reconciliation_state.sql), not in TypeScript.

| # | Guarantee | Mechanism |
|---|-----------|-----------|
| 1 | Entries balance | `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` — checked at `COMMIT`, since an entry is transiently unbalanced while being written |
| 2 | History is append-only | `BEFORE UPDATE OR DELETE` triggers that raise. Corrections are reversing entries |
| 3 | Customer accounts never go negative | `UPDATE … RETURNING` inside a `BEFORE INSERT` trigger: the row lock serialises concurrent spends, and the check runs on the post-update value |
| 4 | Balances never drift | Written in the same transaction as the lines that move them; `ledger_detect_drift()` recomputes from the journal |
| 5 | The audit trail cannot be edited | Same append-only trigger as the journal, on `audit_events` |
| 6 | Lifecycle states move only along legal edges | `BEFORE UPDATE OF status` trigger driven by a `state_transitions` table |

Each raises a distinct SQLSTATE in the `LGR` class, so the service maps them to precise HTTP responses instead of string-matching error messages:

`LGR01` insufficient funds · `LGR02` unbalanced entry · `LGR03` append-only violation · `LGR04` currency mismatch · `LGR05` account not active · `LGR06` illegal state transition

Guarantee 6 closes a gap the ledger cannot close alone. The journal is immutable, but the lifecycle rows beside it are not, and `UPDATE payouts SET status='PENDING'` on a settled payout would make it eligible for settlement a second time. `SUCCEEDED` and `REVERSED` are terminal. `FAILED` deliberately is not — a payout can be marked failed while its funds are still reserved, and blocking the release would strand a customer's money.

---

## Money representation

Integer minor units — kobo, cents — held as `bigint`, never floats. `Money` is a value object that carries its currency and refuses to add NGN to USD.

PostgreSQL returns `BIGINT` as a string specifically so it is not rounded through a JavaScript number on the way in; both drivers preserve that, and `Money.toNumber()` throws rather than silently rounding past 2^53.

The API accepts and returns integers only — `500000` means ₦5,000.00. There is no decimal parsing on the request path, so there is nothing to round:

```json
{ "amount": 500000, "currency": "NGN", "formatted": "₦5,000.00" }
```

Fees are basis points plus a flat component, rounded half-up, always resolving to a whole number of minor units.

---

## Idempotency

Money-moving endpoints require an `Idempotency-Key` header.

| Situation | Result |
|-----------|--------|
| First call | Executes |
| Same key, same body, still running | `409` — retry shortly |
| Same key, same body, finished | Original response replayed, `Idempotent-Replayed: true` |
| Same key, **different** body | `422` — refuses to guess |
| Failed operation | Key released, so a corrected retry works |
| Process died mid-request | Lease lapses after 90s; the next matching retry takes it over |

The claim is an `INSERT` against `UNIQUE(user_id, scope, key)`. The race is settled by PostgreSQL, not by a read-then-write in application code — two simultaneous requests cannot both proceed, because only one `INSERT` survives. A double-tapped "Send" button cannot move money twice.

Beneath it sits a second, independent guard: `journal_entries.reference` is `UNIQUE`. Even with the idempotency layer bypassed entirely, a duplicate posting collides with an index. Webhook-driven entries exploit this deliberately — a settlement reference is *derived* (`WDL_…#SETTLE`) rather than generated, so a redelivered webhook collides instead of posting twice.

---

## Provider integration

The two providers differ in almost every respect, and all of it is normalised behind one port so the ledger never branches on which is in use:

| | Paystack | Flutterwave |
|---|---|---|
| Verification | HMAC-SHA512 of raw body in `x-paystack-signature` | `verif-hash` header equals the dashboard secret hash |
| Amount unit | **Kobo** (minor) | **Naira** (major, decimal) |
| Our reference | `data.reference` | `data.tx_ref` / `data.reference` |
| Outcome | Encoded in the event name | One event name; read `data.status` |

`rawBody: true` is set on the Nest application because re-serialising parsed JSON changes whitespace and key order, which changes the HMAC, which fails every signature. This is the most common way a webhook integration breaks.

Flutterwave's shared-secret header authenticates the *sender* but says nothing about the *body*, so the funding handler re-reads its own stored intent rather than trusting the payload, and flags a mismatch when the settled amount differs from the intended one.

Exercising a webhook locally:

```bash
BODY='{"event":"charge.success","data":{"id":1,"reference":"FND_…","amount":1000000,"currency":"NGN"}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha512 -hmac "$PAYSTACK_SECRET_KEY" | awk '{print $2}')
curl -X POST localhost:3000/v1/webhooks/paystack \
  -H "x-paystack-signature: $SIG" -H 'content-type: application/json' -d "$BODY"
```

---

## Audit trail and traceability

`audit_events` is append-only under the same trigger as the journal. The journal answers *what moved*; the audit trail answers *who asked, from where, under which request*.

Rows written by a money-moving path go on the **caller's transaction**, so the audit row and the money it describes commit or roll back together — an audit trail that can disagree with the ledger is worse than none, because it will be believed. There is a test that fails a transfer on insufficient funds and asserts no `transfer.completed` row survives. Events that must outlive a rollback — a rejected webhook, a failed login — are written detached on their own connection.

Every request carries an `x-request-id` (accepted from the caller when well-formed, generated otherwise, always echoed back, and validated so it cannot inject into log lines). Given any transaction reference:

```
GET /v1/ledger/entries/WDL_M2K9XQ_7F3A9C21       → the debits and credits it produced
GET /v1/admin/audit/payout/WDL_M2K9XQ_7F3A9C21   → what happened to it, and who did it
GET /v1/admin/audit/request/<request-id>         → everything that one API call did
```

Secrets never reach the table: a redactor strips fields matching `password`, `secret`, `token`, `api_key`, `authorization`, `signature`, `cvv` or `pin`, and masks account numbers to their last four digits. Non-sensitive values pass through untouched — a redactor that ate the amounts would make the trail useless.

---

## Authorization and administration

Authentication is a globally applied, default-deny JWT guard — a new money-moving endpoint that forgets its decorator fails closed with `401` rather than shipping unprotected.

Wallet reads are IDOR-safe: requesting a wallet you do not own returns `404`, not `403`, because confirming that someone else's wallet id exists is itself a small leak.

Administrative capability is a `role` column defaulting to `USER`, and the role is deliberately **not** a JWT claim. A claim is a snapshot: revoking someone's admin rights would leave them fully privileged until their token expired, and "we cannot lock out a compromised administrator for an hour" is not an acceptable answer on a system that can freeze wallets. The guard reads the role from the database per request — one indexed lookup on a handful of endpoints, in exchange for immediate revocation. There is a test that revokes the role mid-session and asserts the still-valid token stops working on the next request.

No API grants the role. An endpoint that promotes an account to administrator is a privilege-escalation hole however carefully it is guarded, so it is a deliberate operator action in SQL. `UsersRepository.create` does not accept a role at all, and `forbidNonWhitelisted` rejects a registration payload that tries to smuggle one — also tested.

Every administrative action requires a written reason, recorded on the audit row. Freezing a wallet blocks new movement; it does not touch the balance.

**Reversals** post the mirror of the original as a new entry, linked back via `reverses_entry_id`. The original is never modified — it cannot be. The reversal reference is derived (`…#REVERSAL`), so a double-clicked reversal collides on the unique index rather than refunding twice. A reversal that would push a customer wallet negative fails with `INSUFFICIENT_FUNDS`: forcing it through is a collections decision, not one a reversal endpoint gets to make.

---

## Testing

159 tests. The database is **not** mocked — the suite runs against PGlite, so deferred constraint triggers, plpgsql, SQLSTATEs, generated columns and row locks behave exactly as they will in production. Only the two provider methods that make outbound HTTP calls are stubbed; signature verification and webhook parsing are the real adapters.

```
✓ src/common/money.spec.ts        (24)  integer arithmetic, rounding, precision guards
✓ test/ledger-invariants.spec.ts  (16)  the guarantees, attacked with raw SQL
✓ test/webhooks.spec.ts           (17)  signatures, tampering, redelivery, unit conversion
✓ test/idempotency.spec.ts        (16)  replay, key reuse, double-submit, lease takeover
✓ test/reconciliation.spec.ts     (15)  missing webhooks, mismatches, ledger drift
✓ test/transfers.spec.ts          (13)  fees, three-leg entries, concurrent overdraft
✓ test/audit-trail.spec.ts        (13)  actor/request correlation, redaction, immutability
✓ test/withdrawals.spec.ts        (12)  reserve → settle / reverse, provider failure
✓ test/state-machine.spec.ts      (12)  illegal transitions, freeze/unfreeze
✓ test/webhook-retry.spec.ts      (11)  failure → retry → dead letter, stranded claims
✓ test/admin-reversals.spec.ts    (10)  privilege, escalation attempts, compensating entries
```

The invariant and state-machine tests deliberately bypass the service layer and write SQL directly, to prove the constraint holds even when the code above it is wrong. Every money-moving test ends by asserting the trial balance still balances and no stored balance has drifted from the journal.

The scenarios worth reading, because they are the ones that cost money and are rarely tested:

- **A webhook fails, then the provider redelivers.** The redelivery actually reprocesses, and credits exactly once.
- **A webhook fails and the provider gives up.** The local retry worker drives it to completion with no further delivery.
- **Six simultaneous deliveries of one event.** Exactly one is `PROCESSED`, one journal entry exists, the balance moves once.
- **A handler that died mid-flight.** A row stranded `PROCESSING` with a stale lease is recovered; one with a fresh lease is correctly left alone.
- **Ten concurrent transfers against a balance covering four.** Four succeed, the wallet lands on exactly zero.
- **A stored balance corrupted directly in SQL.** Detected as `BALANCE_RECONCILIATION_ERROR`, and still corrupt afterwards — the system proves it can detect corruption rather than paper over it.
- **A settled payout dragged back to `PENDING`.** Rejected by the database with `LGR06`.
- **An admin role revoked mid-session.** The unexpired token stops working on the next request.

---

## API

Swagger UI at `/docs`. All responses are enveloped — `{ success, data }` or `{ success, error: { code, message, details } }` — with stable machine-readable error codes and no raw database errors.

```
POST   /v1/auth/register              create account + wallet (one transaction)
POST   /v1/auth/login
GET    /v1/wallets/me                 balance
GET    /v1/wallets/me/transactions    statement, keyset-paginated
POST   /v1/funding                    → provider checkout URL          [Idempotency-Key]
POST   /v1/transfers                  wallet → wallet                  [Idempotency-Key]
POST   /v1/withdrawals                wallet → bank                    [Idempotency-Key]
GET    /v1/ledger/trial-balance       debits vs credits, per account
GET    /v1/ledger/integrity           recompute from journal, report drift
GET    /v1/ledger/entries/:reference  full double-entry view of one event
POST   /v1/webhooks/:provider         signature-verified ingestion
GET    /healthz  /readyz              readiness includes ledger integrity
```

Operator endpoints, all requiring `role = ADMIN` and a written reason:

```
POST   /v1/admin/wallets/:id/freeze         block new movement (balance untouched)
POST   /v1/admin/wallets/:id/unfreeze
POST   /v1/admin/entries/:reference/reverse post a compensating entry
POST   /v1/admin/reconciliation             run a sweep now
GET    /v1/admin/discrepancies              open findings, most severe first
POST   /v1/admin/discrepancies/:id/resolve  close one with a reason
GET    /v1/admin/webhooks/failed            failed and dead-lettered events
POST   /v1/admin/webhooks/:id/replay        requeue and reprocess
GET    /v1/admin/audit/:entityType/:id      history of one entity
GET    /v1/admin/audit/request/:requestId   everything one API call did
```

`/readyz` reports degraded if the ledger has drifted. A service whose ledger does not reconcile should be pulled from the load balancer, not left quietly taking payments.

---

## Engineering decisions worth defending

**No ORM.** The interesting parts of this problem are constraints, locking and transaction boundaries, and an ORM abstracts over exactly those. The ledger is plain SQL because the SQL *is* the design.

**Repositories take an explicit `SqlExecutor`.** There is no ambient connection to fall back on, so a multi-step money movement physically cannot run half inside a transaction and half outside it.

**Provider calls happen outside database transactions.** Holding a transaction open across a third-party network call exhausts the pool during a provider slowdown, and the transaction-retry wrapper could otherwise re-invoke the closure and initiate a second payout.

**Ledger lines are inserted in account-id order.** Two concurrent transfers between the same pair of wallets in opposite directions would deadlock if each locked in caller order; sorting by a total order removes the cycle. Display order is preserved separately via a `sequence` column.

**Payouts are never retried automatically.** A transfer that timed out may still have been accepted, so a retry could pay twice. `retries: 0` on that call, and 4xx responses are never retried anywhere.

**Login is timing-flat.** A missing user still gets a bcrypt comparison against a dummy hash, so the endpoint cannot enumerate registered addresses.

**Migrations are forward-only and checksummed.** Rolling a schema backwards in a system holding other people's money is how data gets lost. Editing an already-applied migration is caught at boot rather than silently diverging.

**Background workers are timers, not a broker.** All durable state — payload, status, attempt count, backoff, dead-letter — lives in the database, so the scheduler is the replaceable part. This is a deliberate scope decision, not an oversight; see below.

---

## Limitations

Stated plainly, because knowing where a system stops being production-ready is part of building one.

- **The background workers are in-process `setInterval` timers**, not a queue with its own runtime. Durable state is in the database and the claim mechanism makes concurrent instances safe, so this scales to several replicas without corrupting anything — but it shares a process with request serving, has no independent scaling, and exposes no queue-depth metrics. Beyond a couple of instances the right move is `RECONCILIATION_ENABLED=false` plus an external scheduler hitting the admin endpoints.
- **No metrics or tracing exporter.** There is structured logging, request-id correlation and a queryable audit trail, but nothing emits Prometheus metrics or OpenTelemetry spans. Transaction volume, discrepancy counts and dead-letter depth are all derivable from SQL and all belong on a dashboard.
- **Flutterwave payout lookup is best-effort** — queried by reference with the first match taken. Paystack's `/transfer/verify/:reference` is exact. A production Flutterwave integration should store and query by the provider's own transfer id.
- **Reconciliation cannot recover a payout the provider has never heard of.** It is reported as `UNKNOWN_REFERENCE` with funds still reserved, deliberately: "unknown" can also mean read-after-write lag at the provider, and auto-reversing a payout that is about to land would credit a customer for money that genuinely left.
- **Multi-currency is modelled but not exercised.** The schema is currency-aware throughout and entries are single-currency by constraint, but FX conversion accounts are not implemented and only NGN system accounts are seeded.
- **Disputes and chargebacks, KYC tiers and per-user velocity limits are out of scope.** The reversal machinery is the primitive a dispute flow would build on; the flow itself is not there.
- **Idempotency keys are never purged.** `purgeExpired()` exists and is correct; nothing calls it on a schedule.

Concurrency behaviour is proven against PGlite, which serialises statements on a single backend. The row-locking that makes guarantee 3 hold under genuine parallelism is a PostgreSQL property — run the suite against the `docker compose` stack to exercise it under real contention.
