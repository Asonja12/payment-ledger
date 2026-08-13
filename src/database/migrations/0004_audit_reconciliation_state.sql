-- ===========================================================================
-- 0004_audit_reconciliation_state
--
-- Four additions, each closing a gap that the ledger itself cannot close:
--
--   1. `audit_events` -- an append-only record of *who* caused a financial
--      change, which the journal deliberately does not carry. The journal
--      answers "what moved"; the audit log answers "who asked, from where,
--      under which request id".
--
--   2. Status transition guards on `payouts`, `payment_intents` and `wallets`.
--      The journal is immutable, but these lifecycle rows are not, and an
--      UPDATE that walks a payout from SUCCEEDED back to PENDING would let the
--      settlement path run a second time. The legal transitions are now a
--      database rule rather than a convention the calling code remembers.
--
--   3. Webhook redelivery becomes a retry rather than a silent no-op, plus a
--      dead-letter state. Previously (provider, event_id) meant "already seen",
--      so an event that failed once was answered 200 on every redelivery and
--      never processed again -- a customer whose funding webhook hit a
--      transient error was never credited.
--
--   4. `reconciliation_runs` / `reconciliation_discrepancies` -- somewhere for
--      a mismatch against the provider to *live*. A discrepancy that is only
--      logged is a discrepancy nobody will act on.
--
-- New SQLSTATEs, continuing the 'LGR' class from 0002:
--
--   LGR06  illegal lifecycle state transition
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. audit_events
-- ---------------------------------------------------------------------------

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Dotted event name, e.g. 'transfer.completed', 'wallet.frozen'.
  event text NOT NULL,

  -- Who caused it. SYSTEM covers the background workers, PROVIDER covers
  -- anything originating from a verified webhook -- both are real actors and
  -- collapsing them into "null user" loses the distinction that matters when
  -- reading the history back.
  actor_type text NOT NULL DEFAULT 'USER'
             CHECK (actor_type IN ('USER', 'ADMIN', 'SYSTEM', 'PROVIDER', 'ANONYMOUS')),
  actor_id   text,

  -- What it happened to: ('wallet', <uuid>), ('payout', <reference>), ...
  entity_type text NOT NULL,
  entity_id   text NOT NULL,

  action text NOT NULL CHECK (action IN ('CREATE', 'UPDATE', 'DELETE', 'EXECUTE', 'REJECT')),

  -- Correlation. `request_id` ties an audit row back to the HTTP request, the
  -- application logs and the ledger entry metadata; `entry_reference` ties it
  -- to the exact journal entry that resulted, when one did.
  request_id      text,
  entry_reference text,

  ip         text,
  user_agent text,

  -- Never credentials, tokens, PANs or full account numbers. Enforced by
  -- review and by the redaction helper in audit.service.ts.
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,

  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_events_entity_idx  ON audit_events (entity_type, entity_id, created_at DESC);
CREATE INDEX audit_events_actor_idx   ON audit_events (actor_type, actor_id, created_at DESC);
CREATE INDEX audit_events_event_idx   ON audit_events (event, created_at DESC);
CREATE INDEX audit_events_request_idx ON audit_events (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX audit_events_entry_idx   ON audit_events (entry_reference) WHERE entry_reference IS NOT NULL;

-- The audit log is append-only for the same reason the journal is: a history
-- that can be edited is not evidence of anything.
CREATE TRIGGER audit_events_are_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

-- ---------------------------------------------------------------------------
-- 2. Lifecycle state machines
--
-- One generic trigger, driven by a table of legal edges, so adding a state
-- later is a row rather than a new function. A transition to the same status is
-- always allowed: plenty of UPDATEs touch other columns and leave status alone.
-- ---------------------------------------------------------------------------

CREATE TABLE state_transitions (
  entity      text NOT NULL,
  from_status text NOT NULL,
  to_status   text NOT NULL,
  PRIMARY KEY (entity, from_status, to_status)
);

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  -- payouts: money leaves at PENDING (already reserved on the ledger) and the
  -- bank decides the ending. SUCCEEDED and REVERSED are terminal -- both have
  -- posted their final ledger entry, and a further transition would either
  -- pay twice or refund a payment that landed.
  ('payout', 'PENDING',    'PROCESSING'),
  ('payout', 'PENDING',    'SUCCEEDED'),
  ('payout', 'PENDING',    'FAILED'),
  ('payout', 'PENDING',    'REVERSED'),
  ('payout', 'PROCESSING', 'SUCCEEDED'),
  ('payout', 'PROCESSING', 'FAILED'),
  ('payout', 'PROCESSING', 'REVERSED'),
  -- FAILED is *not* terminal: a payout can be marked failed while its funds are
  -- still reserved, and the reversal that releases them has to be reachable.
  ('payout', 'FAILED',     'REVERSED'),

  -- payment_intents: FAILED -> SUCCEEDED is deliberately legal. A charge can
  -- fail and then genuinely settle on a retry against the same reference, and
  -- the ledger must record the money that actually exists. SUCCEEDED is
  -- terminal -- that is what makes a redelivered charge.success a no-op.
  ('payment_intent', 'PENDING',   'SUCCEEDED'),
  ('payment_intent', 'PENDING',   'FAILED'),
  ('payment_intent', 'PENDING',   'ABANDONED'),
  ('payment_intent', 'FAILED',    'SUCCEEDED'),
  ('payment_intent', 'FAILED',    'ABANDONED'),
  ('payment_intent', 'ABANDONED', 'SUCCEEDED'),

  -- wallets: freezing is reversible, closing is not.
  ('wallet', 'ACTIVE', 'FROZEN'),
  ('wallet', 'ACTIVE', 'CLOSED'),
  ('wallet', 'FROZEN', 'ACTIVE'),
  ('wallet', 'FROZEN', 'CLOSED');

CREATE FUNCTION assert_legal_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_entity text := TG_ARGV[0];
  v_legal  boolean;
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM state_transitions
     WHERE entity = v_entity
       AND from_status = OLD.status
       AND to_status = NEW.status
  ) INTO v_legal;

  IF NOT v_legal THEN
    RAISE EXCEPTION '% % cannot move from % to %',
      v_entity, OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'LGR06';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER payouts_status_transition
  BEFORE UPDATE OF status ON payouts
  FOR EACH ROW EXECUTE FUNCTION assert_legal_transition('payout');

CREATE TRIGGER payment_intents_status_transition
  BEFORE UPDATE OF status ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION assert_legal_transition('payment_intent');

CREATE TRIGGER wallets_status_transition
  BEFORE UPDATE OF status ON wallets
  FOR EACH ROW EXECUTE FUNCTION assert_legal_transition('wallet');

-- ---------------------------------------------------------------------------
-- 3. Webhook retry + dead letter
--
-- The old CHECK constraint has to be replaced rather than extended: PROCESSING
-- (a claim held while a handler runs) and DEAD_LETTER (retries exhausted) are
-- both new.
-- ---------------------------------------------------------------------------

ALTER TABLE webhook_events DROP CONSTRAINT webhook_events_status_check;

ALTER TABLE webhook_events
  ADD CONSTRAINT webhook_events_status_check
  CHECK (status IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED', 'DEAD_LETTER'));

ALTER TABLE webhook_events
  -- When the claim was taken. A handler that dies mid-flight leaves the row
  -- PROCESSING forever, so the claim is a *lease*: once it goes stale another
  -- delivery may take it over. Handlers are idempotent, so a duplicated
  -- takeover is harmless; a permanently stuck event is not.
  ADD COLUMN processing_started_at timestamptz,
  -- Distinct from `attempts`, and the distinction matters:
  --   attempts   = times we have tried to *process* it. Drives the backoff and
  --                the dead-letter threshold.
  --   deliveries = times the provider has *sent* it, duplicates included.
  -- Counting redeliveries of an already-processed event into `attempts` would
  -- march a perfectly healthy event towards the dead-letter queue, so they are
  -- two counters rather than one.
  ADD COLUMN deliveries            int NOT NULL DEFAULT 1,
  -- Backoff for the retry worker.
  ADD COLUMN next_attempt_at       timestamptz,
  -- Denormalised out of the payload so reconciliation can join on it.
  ADD COLUMN reference             text;

CREATE INDEX webhook_events_retry_idx
  ON webhook_events (next_attempt_at)
  WHERE status = 'FAILED';

CREATE INDEX webhook_events_reference_idx
  ON webhook_events (reference)
  WHERE reference IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Reconciliation
-- ---------------------------------------------------------------------------

CREATE TABLE reconciliation_runs (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope    text NOT NULL CHECK (scope IN ('FUNDING', 'PAYOUTS', 'LEDGER', 'ALL')),
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),

  status text NOT NULL DEFAULT 'RUNNING'
         CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),

  checked_count      int NOT NULL DEFAULT 0,
  discrepancy_count  int NOT NULL DEFAULT 0,
  healed_count       int NOT NULL DEFAULT 0,

  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX reconciliation_runs_started_idx ON reconciliation_runs (started_at DESC);

CREATE TABLE reconciliation_discrepancies (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid REFERENCES reconciliation_runs (id) ON DELETE RESTRICT,

  kind text NOT NULL CHECK (kind IN (
    'MISSING_WEBHOOK',            -- provider settled, we never heard about it
    'PROVIDER_NOT_CONFIRMED',     -- we say settled, the provider does not
    'AMOUNT_MISMATCH',
    'CURRENCY_MISMATCH',
    'UNKNOWN_REFERENCE',          -- provider knows a reference we do not
    'DUPLICATE_PROVIDER_EVENT',
    'UNEXPECTED_PROVIDER_STATUS',
    'STALE_PENDING',              -- in flight far longer than it should be
    'BALANCE_RECONCILIATION_ERROR'
  )),

  severity text NOT NULL DEFAULT 'WARNING'
           CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),

  entity_type text NOT NULL,
  entity_id   text NOT NULL,

  -- Both sides of the disagreement, so triage does not need to re-query the
  -- provider to understand what was found.
  expected jsonb NOT NULL DEFAULT '{}'::jsonb,
  actual   jsonb NOT NULL DEFAULT '{}'::jsonb,

  detail text NOT NULL,

  status text NOT NULL DEFAULT 'OPEN'
         CHECK (status IN ('OPEN', 'HEALED', 'RESOLVED', 'IGNORED')),

  -- Set when the reconciler itself corrected the state, e.g. posted the credit
  -- for a funding whose webhook never arrived. Anything touching money records
  -- the entry it produced.
  resolution        text,
  resolution_entry  text,
  resolved_by       text,
  resolved_at       timestamptz,

  created_at timestamptz NOT NULL DEFAULT now()
);

-- At most one *open* discrepancy per (kind, entity): re-running reconciliation
-- every five minutes must not pile up thousands of rows describing the same
-- unresolved problem. Closed rows are unconstrained, so the same problem
-- recurring after being resolved is recorded again rather than swallowed.
CREATE UNIQUE INDEX reconciliation_open_uq
  ON reconciliation_discrepancies (kind, entity_type, entity_id)
  WHERE status = 'OPEN';

CREATE INDEX reconciliation_discrepancies_open_idx
  ON reconciliation_discrepancies (status, severity, created_at DESC);

-- ---------------------------------------------------------------------------
-- 5. Roles
--
-- Freezing a wallet and posting a reversal are administrative powers, and until
-- now every authenticated user had them by virtue of there being no distinction
-- at all. Default USER, so the grant has to be deliberate.
-- ---------------------------------------------------------------------------

ALTER TABLE users
  ADD COLUMN role text NOT NULL DEFAULT 'USER'
  CHECK (role IN ('USER', 'ADMIN'));

-- ---------------------------------------------------------------------------
-- 6. Idempotency leases
--
-- An IN_PROGRESS claim whose process died used to hold the key until it expired
-- 24 hours later, answering every retry with 409. The claim is now a lease: once
-- it lapses, a retry may take it over. The lease is short because the window it
-- protects is a single HTTP request.
-- ---------------------------------------------------------------------------

ALTER TABLE idempotency_keys
  ADD COLUMN lease_expires_at timestamptz NOT NULL DEFAULT (now() + interval '60 seconds'),
  ADD COLUMN request_id       text,
  ADD COLUMN attempts         int NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------------
-- 7. Missing indexes on existing tables
-- ---------------------------------------------------------------------------

-- Walking from an entry to its reversal was a sequential scan.
CREATE INDEX journal_entries_reverses_idx
  ON journal_entries (reverses_entry_id)
  WHERE reverses_entry_id IS NOT NULL;

-- Reconciliation sweeps intents and payouts by (status, age).
CREATE INDEX payment_intents_status_created_idx ON payment_intents (status, created_at);
CREATE INDEX payouts_status_created_idx         ON payouts (status, created_at);
