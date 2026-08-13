-- ===========================================================================
-- 0001_core_schema
--
-- Core tables for the wallet service and the double-entry ledger that sits
-- underneath it.
--
-- Design notes
--   * All monetary values are BIGINT in the currency's *minor unit* (kobo for
--     NGN, cents for USD). Floating point never touches money.
--   * `accounts` is the chart of accounts. Every user wallet owns exactly one
--     LIABILITY account -- the platform owes the user their balance.
--   * `journal_entries` + `ledger_lines` are strictly append-only. Corrections
--     are made by posting a reversing entry, never by mutating history.
--     (Enforced by triggers in 0002.)
--   * `account_balances` is a maintained running balance. It is derived data,
--     but it is written inside the same transaction as the lines that move it,
--     so it can never drift. The UPDATE also acts as the row lock that
--     serialises concurrent debits against the same account.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Enumerations
-- ---------------------------------------------------------------------------

CREATE TYPE account_type AS ENUM (
  'ASSET',
  'LIABILITY',
  'EQUITY',
  'REVENUE',
  'EXPENSE'
);

CREATE TYPE ledger_direction AS ENUM ('DEBIT', 'CREDIT');

CREATE TYPE account_status AS ENUM ('ACTIVE', 'FROZEN', 'CLOSED');

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text        NOT NULL,
  password_hash text        NOT NULL,
  full_name     text        NOT NULL,
  status        text        NOT NULL DEFAULT 'ACTIVE'
                            CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Emails are compared case-insensitively; store as given, index folded.
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));

-- ---------------------------------------------------------------------------
-- accounts -- the chart of accounts
-- ---------------------------------------------------------------------------

CREATE TABLE accounts (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Stable, human-readable handle. System accounts use a namespaced code
  -- (e.g. 'system:psp:paystack:NGN'); wallet accounts use 'wallet:<uuid>'.
  code     text           NOT NULL UNIQUE,
  name     text           NOT NULL,
  type     account_type   NOT NULL,
  currency varchar(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status   account_status NOT NULL DEFAULT 'ACTIVE',

  -- Which direction increases this account. Derived from `type` so it can
  -- never contradict it: assets and expenses grow on the debit side,
  -- liabilities, equity and revenue grow on the credit side.
  normal_balance ledger_direction NOT NULL
    GENERATED ALWAYS AS (
      CASE
        WHEN type IN ('ASSET', 'EXPENSE') THEN 'DEBIT'::ledger_direction
        ELSE 'CREDIT'::ledger_direction
      END
    ) STORED,

  -- Customer-facing accounts must never go negative -- that would mean the
  -- platform handed out money it does not hold. Internal clearing accounts
  -- are allowed to, so that legitimate settlement timing does not deadlock.
  allows_negative_balance boolean NOT NULL DEFAULT false,

  is_system  boolean     NOT NULL DEFAULT false,
  metadata   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX accounts_type_currency_idx ON accounts (type, currency);

-- ---------------------------------------------------------------------------
-- account_balances -- maintained running balance, one row per account
-- ---------------------------------------------------------------------------

CREATE TABLE account_balances (
  account_id    uuid PRIMARY KEY REFERENCES accounts (id) ON DELETE RESTRICT,

  -- Signed in the account's *normal* direction, so a wallet's balance reads
  -- as the positive amount the platform owes the user.
  balance       bigint      NOT NULL DEFAULT 0,

  -- Kept for auditing: they must always reconcile with SUM(ledger_lines).
  total_debits  bigint      NOT NULL DEFAULT 0 CHECK (total_debits  >= 0),
  total_credits bigint      NOT NULL DEFAULT 0 CHECK (total_credits >= 0),

  -- Bumped on every posting. Exposed to clients as an ETag-style version.
  version       bigint      NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- wallets -- the product-level object a user interacts with
-- ---------------------------------------------------------------------------

CREATE TABLE wallets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid       NOT NULL REFERENCES users (id) ON DELETE RESTRICT,

  -- The ledger account backing this wallet. One-to-one and immutable.
  account_id uuid       NOT NULL UNIQUE REFERENCES accounts (id) ON DELETE RESTRICT,

  currency   varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status     text       NOT NULL DEFAULT 'ACTIVE'
                        CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- A user holds at most one wallet per currency.
  CONSTRAINT wallets_user_currency_uq UNIQUE (user_id, currency)
);

CREATE INDEX wallets_user_idx ON wallets (user_id);

-- ---------------------------------------------------------------------------
-- journal_entries -- one atomic, balanced financial event
-- ---------------------------------------------------------------------------

CREATE TABLE journal_entries (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Business-level idempotency for the ledger itself. Posting the same
  -- reference twice is a unique-violation, not a duplicate entry -- this is
  -- the last line of defence behind the API idempotency layer.
  reference text NOT NULL UNIQUE,

  kind      text NOT NULL CHECK (kind IN (
              'WALLET_FUNDING',
              'WALLET_TRANSFER',
              'WITHDRAWAL_RESERVE',
              'WITHDRAWAL_SETTLEMENT',
              'WITHDRAWAL_REVERSAL',
              'REVERSAL',
              'ADJUSTMENT'
            )),

  currency  varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  narration text       NOT NULL,
  metadata  jsonb      NOT NULL DEFAULT '{}'::jsonb,

  -- The entry this one reverses, when applicable.
  reverses_entry_id uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,

  posted_at  timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX journal_entries_kind_posted_idx ON journal_entries (kind, posted_at DESC);
CREATE INDEX journal_entries_metadata_idx    ON journal_entries USING gin (metadata);

-- ---------------------------------------------------------------------------
-- ledger_lines -- the debits and credits of an entry
-- ---------------------------------------------------------------------------

CREATE TABLE ledger_lines (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL REFERENCES journal_entries (id) ON DELETE RESTRICT,

  -- Position within the entry; makes entries render deterministically.
  sequence  smallint NOT NULL CHECK (sequence >= 0),

  account_id uuid             NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
  direction  ledger_direction NOT NULL,

  -- Always positive. Direction carries the sign; a negative debit is really
  -- a credit and allowing both spellings is how ledgers get corrupted.
  amount     bigint     NOT NULL CHECK (amount > 0),
  currency   varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),

  -- The account's balance immediately after this line was applied. Written by
  -- the balance trigger, which makes statements renderable without replaying
  -- the whole account history.
  balance_after bigint NOT NULL,

  narration  text,
  metadata   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ledger_lines_entry_sequence_uq UNIQUE (entry_id, sequence)
);

CREATE INDEX ledger_lines_entry_idx   ON ledger_lines (entry_id);
CREATE INDEX ledger_lines_account_idx ON ledger_lines (account_id, created_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- payment_intents -- an attempt to fund a wallet through a provider
-- ---------------------------------------------------------------------------

CREATE TABLE payment_intents (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,

  user_id   uuid       NOT NULL REFERENCES users (id)   ON DELETE RESTRICT,
  wallet_id uuid       NOT NULL REFERENCES wallets (id) ON DELETE RESTRICT,
  amount    bigint     NOT NULL CHECK (amount > 0),
  currency  varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),

  provider           text NOT NULL CHECK (provider IN ('paystack', 'flutterwave')),
  provider_reference text,
  authorization_url  text,

  status text NOT NULL DEFAULT 'PENDING'
         CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'ABANDONED')),

  -- Set once the credit has been posted. Its presence is what makes webhook
  -- replays harmless.
  entry_id       uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,
  failure_reason text,
  metadata       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX payment_intents_provider_ref_uq
  ON payment_intents (provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE INDEX payment_intents_user_idx ON payment_intents (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- payouts -- a withdrawal out of a wallet to a bank account
-- ---------------------------------------------------------------------------

CREATE TABLE payouts (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,

  user_id   uuid NOT NULL REFERENCES users (id)   ON DELETE RESTRICT,
  wallet_id uuid NOT NULL REFERENCES wallets (id) ON DELETE RESTRICT,

  -- amount = what the customer receives. fee = what we keep.
  -- total_debited = amount + fee, and is what leaves the wallet.
  amount        bigint     NOT NULL CHECK (amount > 0),
  fee           bigint     NOT NULL DEFAULT 0 CHECK (fee >= 0),
  total_debited bigint     NOT NULL CHECK (total_debited > 0),
  currency      varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),

  recipient_bank_code      text NOT NULL,
  recipient_account_number text NOT NULL,
  recipient_account_name   text NOT NULL,

  provider           text NOT NULL CHECK (provider IN ('paystack', 'flutterwave')),
  provider_reference text,

  status text NOT NULL DEFAULT 'PENDING'
         CHECK (status IN ('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'REVERSED')),

  reserve_entry_id uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,
  final_entry_id   uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,

  failure_reason text,
  metadata       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT payouts_total_matches_parts CHECK (total_debited = amount + fee)
);

CREATE UNIQUE INDEX payouts_provider_ref_uq
  ON payouts (provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE INDEX payouts_user_idx ON payouts (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- idempotency_keys -- API-level replay protection
-- ---------------------------------------------------------------------------

CREATE TABLE idempotency_keys (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,

  -- Endpoint namespace, so the same key on two endpoints does not collide.
  scope   text NOT NULL,
  key     text NOT NULL,

  -- SHA-256 of the canonicalised request body. Reusing a key with a different
  -- payload is a client bug and must be reported, not silently replayed.
  request_hash text NOT NULL,

  status text NOT NULL DEFAULT 'IN_PROGRESS'
         CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),

  response_status  int,
  response_body    jsonb,

  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  expires_at   timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),

  CONSTRAINT idempotency_keys_scope_key_uq UNIQUE (user_id, scope, key)
);

CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- webhook_events -- every provider callback, stored before it is trusted
-- ---------------------------------------------------------------------------

CREATE TABLE webhook_events (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('paystack', 'flutterwave')),

  -- The provider's own event id where one exists, otherwise a digest of the
  -- raw payload. Either way it is what makes redelivery a no-op.
  event_id   text  NOT NULL,
  event_type text  NOT NULL,
  payload    jsonb NOT NULL,
  signature  text,

  status text NOT NULL DEFAULT 'RECEIVED'
         CHECK (status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')),

  attempts     int NOT NULL DEFAULT 0,
  error        text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,

  CONSTRAINT webhook_events_provider_event_uq UNIQUE (provider, event_id)
);

CREATE INDEX webhook_events_status_idx ON webhook_events (status, received_at);
