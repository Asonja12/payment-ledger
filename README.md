# Wallet & Transaction Service

A production-shaped wallet API — fund, transfer, withdraw — with a **double-entry ledger** underneath and a **verified webhook receiver** for Paystack and Flutterwave sandbox.

Built with NestJS, TypeScript and PostgreSQL. No ORM: the ledger is plain SQL, because the interesting parts of this problem are the constraints, the locking and the transaction boundaries, and an ORM mostly hides those.

---

## The one-paragraph version

Every balance in this system is derived from an append-only journal of balanced debits and credits. You cannot update a posted line, you cannot delete one, and you cannot write an entry whose debits and credits disagree — not because the service is careful, but because the **database refuses**. A wallet cannot go negative under any amount of concurrency, and that guarantee comes from a row lock inside a trigger rather than from a balance check in application code. Every money-moving endpoint is idempotent. Every webhook is signature-verified against raw bytes before it is parsed, retried with backoff until it succeeds or is dead-lettered, and can only take effect once. Every financial action is recorded in an append-only audit trail with an actor and a request id, and a reconciler pulls the provider's own records to catch the webhooks that never arrived.

```
$ curl localhost:3000/v1/ledger/trial-balance
  wallet:7ec7b4eb…            DR        ₦0.00   CR   ₦42,500.00
  wallet:da83c95e…            DR        ₦0.00   CR   ₦32,500.00
  system:equity:opening…      DR   ₦75,000.00   CR        ₦0.00
  TOTAL                       DR   ₦75,000.00   CR   ₦75,000.00
  balanced: true
```

---

## Quickstart

**No Docker, no Postgres install, no config.** The service can run against PGlite — real PostgreSQL 16 compiled to WebAssembly, embedded in the process:

```bash
npm install
cp .env.example .env          # then set DB_DRIVER=pglite and any JWT_SECRET ≥32 chars
npm run seed                  # two demo users with opening balances
npm run start:dev
```

Open <http://localhost:3000/docs> for Swagger. Demo credentials: `ada@example.com` / `demo-password-2024`.

**With real Postgres:**

```bash
docker compose up --build
```

**Run the tests** — 159 of them, against real Postgres semantics, no mocks of the database:

```bash
npm test
```

---

## Why a double-entry ledger

A single `balance` column is the intuitive design and it is wrong for money. It answers "how much is there?" but not "why?", and the moment those two disagree there is no way to tell which is correct. Double entry makes the balance a *derived* fact that is reconstructible from history, and makes imbalance detectable rather than silent.

Every financial event is one **journal entry** made of two or more **lines**. Debits always equal credits, so the whole system self-checks with one query — the trial balance.

A user's wallet is a **LIABILITY** account, not an asset. The money is not the platform's; it is owed to the user. Getting this backwards is how a wallet ledger ends up reporting a healthy balance sheet while being insolvent.

### The four flows

Amounts in kobo. `system:*` are platform accounts, `wallet:*` are user accounts.

**Fund a wallet** — ₦10,000 arrives via Paystack:

```
DR  system:asset:psp:paystack:NGN   1000000   ← we now hold this at the PSP
CR  wallet:<user>                   1000000   ← we now owe it to the user
```

**Transfer** — ₦2,000 from A to B, ₦40 fee. One entry, three legs, no intermediate state where the money is in neither wallet:

```
DR  wallet:A                         204000
CR  wallet:B                         200000
CR  system:revenue:fees:NGN            4000
```

**Withdraw** — ₦5,000 out, ₦25 fee. Three states, because a payout leaves the platform and the bank decides the outcome minutes or hours later:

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

The reserve step is what stops a user spending the same money twice while a payout is in flight. `payouts_pending` is configured to forbid a negative balance, so settling or reversing the same payout twice fails loudly at the database instead of quietly paying someone twice.

Full walkthrough with T-accounts: [`docs/LEDGER.md`](docs/LEDGER.md).

---

## What the database guarantees

These live in [`0002_ledger_invariants.sql`](src/database/migrations/0002_ledger_invariants.sql) and [`0004_audit_reconciliation_state.sql`](src/database/migrations/0004_audit_reconciliation_state.sql), not in TypeScript. An invariant that only holds on the code path you remembered to route through is not an invariant.

| # | Guarantee | Mechanism |
|---|-----------|-----------|
| 1 | Entries balance | `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` — checked at `COMMIT`, since an entry is transiently unbalanced while being written |
| 2 | History is append-only | `BEFORE UPDATE OR DELETE` triggers that raise. Corrections are reversing entries |
| 3 | Customer accounts never go negative | `UPDATE … RETURNING` inside a `BEFORE INSERT` trigger: the row lock serialises concurrent spends, and the check runs on the post-update value |
| 4 | Balances never drift | Written in the same transaction as the lines that move them; `ledger_detect_drift()` recomputes from the journal and returns disagreements |
| 5 | The audit trail cannot be edited | Same append-only trigger as the journal, on `audit_events` |
| 6 | Lifecycle states move only along legal edges | `BEFORE UPDATE OF status` trigger driven by a `state_transitions` table, on `payouts`, `payment_intents` and `wallets` |

Each raises a distinct `SQLSTATE` in the `LGR` class, so the service maps them to precise HTTP responses instead of string-matching error messages:

`LGR01` insufficient funds · `LGR02` unbalanced entry · `LGR03` append-only violation · `LGR04` currency mismatch · `LGR05` account not active · `LGR06` illegal state transition

**Guarantee 6** closes a gap the ledger cannot close by itself. The journal is immutable, but the lifecycle rows beside it are not, and `UPDATE payouts SET status='PENDING'` on a settled payout would make it eligible for settlement a second time. `SUCCEEDED` and `REVERSED` are now terminal at the database. `FAILED` deliberately is not — a payout can be marked failed while its funds are still reserved, and blocking the release would strand a customer's money.

**Guarantee 3 is the load-bearing one.** The naive implementation reads the balance, compares, then inserts — a TOCTOU race that lets two concurrent withdrawals both see sufficient funds. Here there is no application-side balance read at all. The trigger's `UPDATE` takes an exclusive row lock on `account_balances`, so the second transaction blocks until the first commits and then evaluates against the true post-spend figure.

There is a test for exactly this: ten concurrent transfers against a balance that covers four. Four succeed, six get `422`, and the wallet lands on exactly zero.

---

## Money

Integer minor units — kobo, cents — held as `bigint`, never floats. `Money` is a value object that carries its currency and refuses to add NGN to USD.

Postgres returns `BIGINT` as a string specifically so it is not rounded through a JavaScript number on the way in; both drivers are configured to preserve that, and `Money.toNumber()` throws rather than silently rounding past 2^53.

The API accepts and returns integers only — `500000` means ₦5,000.00. There is no decimal parsing on the request path, so there is nothing to round. Responses include a formatted string for display:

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
| Process died mid-request | Lease lapses after 90s; the next retry takes it over |

The claim is an `INSERT` against `UNIQUE(user_id, scope, key)`. The race is settled by Postgres, not by a read-then-write in application code — two simultaneous requests cannot both proceed, because only one `INSERT` survives. A double-tapped "Send" button cannot move money twice.

The claim is also a **lease**. A process that died between claiming a key and completing it used to hold that key until it expired 24 hours later, answering every retry with `409` for an operation that never actually happened — the customer simply could not send that transfer again for a day. A lapsed lease may now be taken over, but only while the row is still `IN_PROGRESS` and only when the request body hashes identically. A `COMPLETED` row is never reclaimed at any age, which is what keeps the actual double-spend guarantee intact.

Underneath that sits a second, independent guard: `journal_entries.reference` is `UNIQUE`. Even if the idempotency layer were bypassed entirely, a duplicate posting collides with an index.

Webhook-driven entries exploit this deliberately — a settlement reference is *derived* (`WDL_…#SETTLE`) rather than generated, so a redelivered webhook collides instead of posting twice.

---

## Webhooks

The order of operations is the design:

1. **Verify the signature against raw bytes.** Nothing else happens first. An unverified webhook is an unauthenticated request to move money, and nothing about it is written to `webhook_events` — an unverified body is attacker-controlled and does not belong in a table other code trusts. The rejection itself is audited.
2. **Record the event and claim it**, in a single `INSERT … ON CONFLICT DO UPDATE … RETURNING`, so a crash mid-handler leaves evidence to replay from and two simultaneous deliveries cannot both proceed.
3. **Process in one transaction**, then mark the claim terminal.

### Dedupe means "finished with", not "seen before"

This distinction is the whole design, and getting it wrong is expensive. The original implementation deduplicated on `UNIQUE(provider, event_id)` alone: an event that failed once was answered `200` on every subsequent redelivery and never processed again. A customer whose `charge.success` hit a transient database error was **never credited**, and the provider stopped retrying because we kept telling it everything was fine. No error was raised anywhere.

| Stored status | A redelivery is… |
|---|---|
| `PROCESSED` / `IGNORED` | a duplicate — no-op, `200` |
| `DEAD_LETTER` | a duplicate — no-op, `200`, waiting for a human |
| `RECEIVED` / `FAILED` | **retryable** — claimed and processed |
| `PROCESSING`, fresh lease | genuinely in flight elsewhere — `200`, no-op |
| `PROCESSING`, lease older than 120s | a crashed handler — claimed and processed |

A processing failure always answers **5xx**, never the handler's natural `404` or `422`. Providers read a 4xx as "permanently rejected, stop retrying"; telling them to give up on an event that would have succeeded moments later is how the money goes missing. The real cause is preserved in the log and on `webhook_events.error`; only the wire status is flattened.

Recovery does not depend on the provider either. Failed events carry an exponential backoff (~1m, 5m, 25m, 2h, 10h) and are drained by an in-process worker; past `WEBHOOK_MAX_ATTEMPTS` they are dead-lettered rather than retried forever, and an admin can requeue them from `POST /v1/admin/webhooks/:id/replay`. Two counters are kept, not one: `attempts` drives the backoff and the dead-letter threshold, while `deliveries` counts what the provider sent — folding duplicate deliveries into `attempts` would march a perfectly healthy event towards the dead-letter queue.

Handlers stay independently idempotent regardless, so none of this is load-bearing on its own: intents and payouts are re-read `FOR UPDATE` and skipped when already final, and settlement references are *derived* (`WDL_…#SETTLE`) rather than generated, so a second posting collides with the `UNIQUE` index.

The retry worker is a `setInterval`, not a queue broker. The durable state — payload, status, attempt count, backoff, dead-letter — lives in the table, so the scheduler is the replaceable part; pointing an external cron at the admin endpoints instead is a configuration change rather than a rewrite. The claim is what makes it safe to run several instances at once.

`rawBody: true` is set on the Nest application because re-serialising parsed JSON changes whitespace and key order, which changes the HMAC, which fails every signature. This is the most common way a webhook integration breaks.

| | Paystack | Flutterwave |
|---|---|---|
| Verification | HMAC-SHA512 of raw body, keyed on the secret key, in `x-paystack-signature` | `verif-hash` header equals the dashboard secret hash |
| Amount unit | **Kobo** (minor) | **Naira** (major, decimal) |
| Our reference | `data.reference` | `data.tx_ref` / `data.reference` |
| Outcome | Encoded in the event name | One event name; read `data.status` |

Both are normalised behind one `PaymentProvider` port, so the ledger never branches on which provider is in use. Comparisons are constant-time.

Note that Flutterwave's shared-secret header authenticates the *sender* but says nothing about the *body* — so the funding handler re-reads its own stored intent rather than trusting the payload, and records a mismatch flag when the settled amount differs from the intended one.

Local testing:

```bash
# Paystack
BODY='{"event":"charge.success","data":{"id":1,"reference":"FND_…","amount":1000000,"currency":"NGN"}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha512 -hmac "$PAYSTACK_SECRET_KEY" | awk '{print $2}')
curl -X POST localhost:3000/v1/webhooks/paystack -H "x-paystack-signature: $SIG" -H 'content-type: application/json' -d "$BODY"
```

---

## Reconciliation

Webhooks are the one part of the system nobody controls. They get dropped, delayed past the provider's own retry budget, and delivered for transactions we have no record of. Waiting for a webhook that is never coming is not a recovery strategy, so the reconciler **pulls**: it asks the provider directly about anything that has been un-finalised for longer than `RECONCILIATION_STALE_AFTER_MS`, and it checks the ledger against itself.

Two rules shape all of it.

**Heal only in the direction the money already went.** A charge the provider confirms as settled is credited, because the money genuinely exists and the customer is owed it. Nothing ever debits a customer to correct our bookkeeping, and nothing rewrites a balance directly: every correction is an ordinary posting through the same service a webhook would call, hitting the same idempotency guards — so a webhook arriving hours later is still a no-op.

**Never resolve a disagreement about an amount.** If the provider and the ledger disagree on how much moved, both figures are recorded and the sweep stops. Guessing which one is right is how a reconciliation tool turns a discrepancy into a loss.

| Finding | Severity | Action |
|---|---|---|
| `MISSING_WEBHOOK` | warning | **Healed** — credit, settle or reverse from the provider's record |
| `AMOUNT_MISMATCH` | critical | Reported only |
| `CURRENCY_MISMATCH` | critical | Reported only |
| `UNKNOWN_REFERENCE` | warning | Reported only — an "unknown" payout may still be about to land |
| `STALE_PENDING` | warning | Reported only |
| `PROVIDER_NOT_CONFIRMED` | critical | Reported only |
| `BALANCE_RECONCILIATION_ERROR` | critical | Reported only — **never silently corrected** |

That last one is the point of the whole exercise. `ledger_detect_drift()` recomputes every balance from the journal; if a stored balance disagrees, the system has been corrupted by something outside the posting path. Quietly rewriting the balance would destroy the only evidence that anything was wrong, so the discrepancy is raised and the number is left alone. There is a test that corrupts a balance directly in SQL and asserts both that the drift is detected and that the corrupt value is still there afterwards.

Findings are written to `reconciliation_discrepancies` with a partial unique index on `status = 'OPEN'`, so a sweep running every five minutes collapses onto one row per unresolved problem instead of burying its own findings. Nothing is ever deleted; an admin closes a finding as `RESOLVED` or `IGNORED` with a mandatory reason, and that decision is itself audited.

---

## Audit trail

`audit_events` is append-only under the same trigger as the journal. The journal answers *what moved*; the audit trail answers *who asked, from where, under which request id*.

Rows written by a money-moving path go on the **caller's transaction**, so the audit row and the money it describes commit or roll back together — an audit trail that can disagree with the ledger is worse than none, because it will be believed. There is a test that fails a transfer on insufficient funds and asserts that no `transfer.completed` row survives. Events with no surrounding transaction, or that must survive one being rolled back — a rejected webhook, a failed login — are written detached, on their own connection.

Every request gets an `x-request-id` (accepted from the caller if it is well-formed, generated otherwise, and always echoed back), carried through an `AsyncLocalStorage` so services do not have to thread a context object through every signature. Given a transaction reference you can reach its ledger entry, its audit rows, and every other thing the same API call did:

```
GET /v1/admin/audit/payout/WDL_M2K9XQ_7F3A9C21   → what happened to this payout
GET /v1/admin/audit/request/<request-id>         → everything that one call did
GET /v1/ledger/entries/WDL_M2K9XQ_7F3A9C21       → the debits and credits it produced
```

Secrets never reach the table: a redactor strips anything key-matching `password`, `secret`, `token`, `api_key`, `authorization`, `signature`, `cvv` or `pin`, and masks account numbers to their last four digits. Non-sensitive values pass through untouched — a redactor that ate the amounts would make the trail useless.

---

## Administration

Freezing a wallet and posting a reversal are privileged, and until recently every authenticated user could do both, because there was no distinction. There is now a `role` column defaulting to `USER`.

The role is deliberately **not** a JWT claim. A claim is a snapshot: revoking someone's admin rights would leave them fully privileged until their token expired, and "we cannot lock out a compromised administrator for an hour" is not an acceptable answer on a system that can freeze wallets. `AdminGuard` reads the role from the database on each request — one indexed lookup on a handful of endpoints, in exchange for immediate revocation. There is a test that revokes the role mid-session and asserts the still-valid token stops working.

There is no API that grants the role. An endpoint that promotes an account to administrator is a privilege-escalation hole however carefully it is guarded, so it is a deliberate operator action in SQL or the seed script. `UsersRepository.create` does not accept a role at all, and `forbidNonWhitelisted` rejects a registration payload that tries to smuggle one.

Every administrative action requires a `reason` of at least 8 characters, which is recorded on the audit row. Freezing a wallet blocks new movement; it does not touch the balance.

**Reversals** post the mirror of the original as a new entry, linked back to it via `reverses_entry_id`. The original is never modified — it cannot be. The reversal reference is derived (`…#REVERSAL`), so a double-clicked reversal collides on the `UNIQUE` index rather than refunding twice. A reversal that would push a customer wallet negative fails with `INSUFFICIENT_FUNDS`: forcing it through is a collections decision, not something a reversal endpoint gets to make.

---

## Testing

159 tests. The database is **not** mocked — the suite runs against PGlite, so deferred constraint triggers, plpgsql, `SQLSTATE`s, generated columns and row locks all behave exactly as they will in production. Only the two provider methods that make outbound HTTP calls are stubbed; signature verification and webhook parsing are the real adapters.

```
✓ src/common/money.spec.ts        (24)  integer arithmetic, rounding, precision guards
✓ test/ledger-invariants.spec.ts  (16)  the four guarantees, attacked with raw SQL
✓ test/transfers.spec.ts          (13)  fees, three-leg entries, concurrent overdraft
✓ test/withdrawals.spec.ts        (12)  reserve → settle / reverse, provider failure
✓ test/webhooks.spec.ts           (17)  signatures, tampering, redelivery, unit conversion
✓ test/idempotency.spec.ts        (16)  replay, key reuse, double-submit, lease takeover
✓ test/webhook-retry.spec.ts      (11)  failure → retry → dead letter, stranded claims
✓ test/reconciliation.spec.ts     (15)  missing webhooks, mismatches, ledger drift
✓ test/audit-trail.spec.ts        (13)  actor/request correlation, redaction, immutability
✓ test/state-machine.spec.ts      (12)  illegal transitions, freeze/unfreeze
✓ test/admin-reversals.spec.ts    (10)  privilege, escalation attempts, compensating entries
```

The invariant and state-machine tests deliberately bypass the service layer and write SQL directly, to prove the constraint holds even when the code above it is wrong. Every money-moving test ends by asserting the trial balance still balances and no stored balance has drifted from the journal.

The scenarios worth calling out, because they are the ones that cost money and are rarely tested:

- **A webhook fails, then the provider redelivers.** Asserts the redelivery actually reprocesses and credits exactly once — the regression test for the bug described above.
- **A webhook fails and the provider gives up.** The local retry worker drives it to completion with no further delivery.
- **Six simultaneous deliveries of one event.** Exactly one is `PROCESSED`, one journal entry exists, the balance moves once.
- **A handler that died mid-flight.** A row stranded `PROCESSING` with a stale lease is recovered; one with a fresh lease is correctly left alone.
- **Eight concurrent withdrawals against a balance covering three.** Three succeed, the wallet lands on exactly zero.
- **A stored balance corrupted directly in SQL.** Detected as `BALANCE_RECONCILIATION_ERROR`, and still corrupt afterwards — the system proves it can detect corruption rather than paper over it.
- **A settled payout dragged back to `PENDING`.** Rejected by the database with `LGR06`.
- **An admin role revoked mid-session.** The unexpired token stops working on the next request.

---

## API

Swagger UI at `/docs`. All responses are enveloped: `{ success, data }` or `{ success, error: { code, message, details } }`, with stable machine-readable error codes.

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

## Notable decisions

**Repositories take an explicit `SqlExecutor`.** There is no ambient connection. A multi-step money movement physically cannot run half inside a transaction and half outside it, because there is nothing to fall back to.

**Provider calls happen outside database transactions.** Holding a transaction open across a third-party network call exhausts the pool during a provider slowdown, and the retry logic could otherwise re-invoke the closure and initiate a second payout.

**Lines are inserted in account-id order.** Two concurrent transfers between the same pair of wallets in opposite directions would deadlock if each locked in caller order; sorting by a total order removes the cycle. Display order is preserved separately via `sequence`.

**Payouts are never retried automatically.** A transfer that timed out may still have been accepted. `retries: 0` on that call, and 4xx responses are never retried anywhere.

**Login is timing-flat.** A missing user still gets a bcrypt comparison against a dummy hash, so the endpoint cannot be used to enumerate registered addresses.

**Migrations are forward-only and checksummed.** Rolling a schema backwards in a system holding other people's money is how data gets lost. Editing an applied migration is caught at boot.

---

## Known gaps

Honest about what a real deployment would still need:

- **The workers are in-process timers.** `setInterval` inside the API process, not a queue with its own runtime. Every durable property — payload, status, attempt count, backoff, dead-letter — is in the database, and the claim makes concurrent instances safe, so this scales to several replicas without corrupting anything. But it shares a process with request serving, has no independent scaling, and no queue-depth metrics. `RECONCILIATION_ENABLED=false` plus an external cron against the admin endpoints is the recommended arrangement beyond a couple of instances.
- **No metrics or tracing exporter.** There is structured logging, request-id correlation and a queryable audit trail, but nothing emits Prometheus metrics or OpenTelemetry spans. Transaction volumes, discrepancy counts and dead-letter depth are all derivable from SQL and all deserve to be on a dashboard.
- **Flutterwave payout lookup is best-effort.** Its transfers endpoint is queried by reference and the first match taken; anything else is treated as not-found. Paystack's `/transfer/verify/:reference` is exact. A production Flutterwave integration should store and query by the provider's own transfer id.
- **Reconciliation cannot recover a payout the provider has never heard of.** It is reported as `UNKNOWN_REFERENCE` with the customer's funds still reserved, deliberately — "unknown" can also mean read-after-write lag, and auto-reversing a payout that is about to land would credit a customer for money that has genuinely left. Resolving it needs a human and the provider's support desk.
- **Multi-currency.** The schema is currency-aware throughout and entries are single-currency by constraint, but FX conversion accounts are not implemented, and only NGN system accounts are seeded. A second currency needs a migration adding its chart of accounts.
- **No wallet creation endpoint.** One wallet per user per currency, provisioned at registration. With only NGN configured there is nothing a second wallet could be denominated in.
- **Disputes and chargebacks**, KYC tiers, and per-user velocity limits are out of scope. The reversal machinery is the primitive a dispute flow would be built on, but the flow itself is not there.
- **Idempotency keys are never purged.** `purgeExpired()` exists and is correct; nothing calls it on a schedule.

Concurrency behaviour is proven against PGlite, which serialises statements on a single backend. The row-locking that makes guarantee 3 hold under genuine parallelism is a PostgreSQL property — exercise it against the `docker compose` stack to see it under real contention.
