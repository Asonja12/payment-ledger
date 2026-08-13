-- ===========================================================================
-- 0002_ledger_invariants
--
-- The rules that make this a ledger rather than a table of numbers. All four
-- live in the database, not the application, because an invariant that is only
-- enforced by the code path you remembered to route through is not an
-- invariant:
--
--   1. Every journal entry balances: SUM(debits) = SUM(credits).
--   2. History is append-only. No UPDATE, no DELETE, ever.
--   3. Customer accounts cannot go negative, under any interleaving.
--   4. Running balances are written in the same transaction as the lines that
--      move them, so they cannot drift from the journal.
--
-- Errors raise application-specific SQLSTATEs (class 'LGR') so the service
-- layer can map them to precise HTTP responses instead of string-matching.
--
--   LGR01  insufficient funds
--   LGR02  unbalanced / malformed journal entry
--   LGR03  attempted mutation of append-only history
--   LGR04  currency mismatch
--   LGR05  account not active
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Every account gets a balance row the moment it exists, so the posting path
-- never has to branch on "does this row exist yet".
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_create_balance_row() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO account_balances (account_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER accounts_create_balance_row
  AFTER INSERT ON accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_create_balance_row();

-- ---------------------------------------------------------------------------
-- Invariant 3 + 4: apply a line to its account's running balance.
--
-- This is a BEFORE INSERT trigger so it can stamp `balance_after` onto the row
-- being written. The UPDATE against `account_balances` takes an exclusive row
-- lock, which is what serialises concurrent spends from the same wallet: two
-- transactions trying to drain the same balance queue up rather than both
-- reading the pre-spend figure. The overdraft check then runs against the
-- post-update value, so it is correct without any application-level locking,
-- advisory locks, or SERIALIZABLE retries.
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_apply_line_to_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_type            account_type;
  v_status          account_status;
  v_code            text;
  v_currency        varchar(3);
  v_normal          ledger_direction;
  v_allows_negative boolean;
  v_delta           bigint;
  v_balance         bigint;
BEGIN
  SELECT type, status, code, currency, normal_balance, allows_negative_balance
    INTO v_type, v_status, v_code, v_currency, v_normal, v_allows_negative
    FROM accounts
   WHERE id = NEW.account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger account % does not exist', NEW.account_id
      USING ERRCODE = '23503';
  END IF;

  IF v_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'ledger account % (%) is % and cannot be posted to',
      NEW.account_id, v_code, v_status
      USING ERRCODE = 'LGR05';
  END IF;

  IF v_currency <> NEW.currency THEN
    RAISE EXCEPTION 'currency mismatch: line is % but account % holds %',
      NEW.currency, v_code, v_currency
      USING ERRCODE = 'LGR04';
  END IF;

  -- Signed against the account's normal balance, so `balance` always reads as
  -- the intuitive positive figure for that account type.
  IF NEW.direction = v_normal THEN
    v_delta := NEW.amount;
  ELSE
    v_delta := -NEW.amount;
  END IF;

  UPDATE account_balances
     SET balance       = balance + v_delta,
         total_debits  = total_debits
                         + CASE WHEN NEW.direction = 'DEBIT'  THEN NEW.amount ELSE 0 END,
         total_credits = total_credits
                         + CASE WHEN NEW.direction = 'CREDIT' THEN NEW.amount ELSE 0 END,
         version       = version + 1,
         updated_at    = now()
   WHERE account_id = NEW.account_id
  RETURNING balance INTO v_balance;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'balance row missing for ledger account % (%)', NEW.account_id, v_code
      USING ERRCODE = '23503';
  END IF;

  IF v_balance < 0 AND NOT v_allows_negative THEN
    RAISE EXCEPTION 'insufficient funds in account %: balance would fall to %',
      v_code, v_balance
      USING ERRCODE = 'LGR01';
  END IF;

  NEW.balance_after := v_balance;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_lines_apply_balance
  BEFORE INSERT ON ledger_lines
  FOR EACH ROW EXECUTE FUNCTION ledger_apply_line_to_balance();

-- ---------------------------------------------------------------------------
-- Invariant 1: entries balance.
--
-- Deferred to COMMIT: an entry is written one line at a time, so it is
-- transiently unbalanced by construction. Checking at commit is the only point
-- at which "did this entry balance" is a meaningful question -- and because it
-- is a real constraint trigger, no code path can skip it.
--
-- The same pass rejects single-legged entries and entries that mix currencies
-- (cross-currency movement needs explicit FX legs through a conversion
-- account, which keeps each entry single-currency).
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_assert_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_debits     bigint;
  v_credits    bigint;
  v_lines      int;
  v_currencies int;
  v_reference  text;
BEGIN
  SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'DEBIT'),  0),
         COALESCE(SUM(amount) FILTER (WHERE direction = 'CREDIT'), 0),
         COUNT(*),
         COUNT(DISTINCT currency)
    INTO v_debits, v_credits, v_lines, v_currencies
    FROM ledger_lines
   WHERE entry_id = NEW.entry_id;

  SELECT reference INTO v_reference FROM journal_entries WHERE id = NEW.entry_id;

  IF v_lines < 2 THEN
    RAISE EXCEPTION 'journal entry % has % line(s); double-entry requires at least two',
      COALESCE(v_reference, NEW.entry_id::text), v_lines
      USING ERRCODE = 'LGR02';
  END IF;

  IF v_currencies > 1 THEN
    RAISE EXCEPTION 'journal entry % mixes currencies; post FX through a conversion account',
      COALESCE(v_reference, NEW.entry_id::text)
      USING ERRCODE = 'LGR02';
  END IF;

  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'journal entry % does not balance: debits=% credits=% (difference %)',
      COALESCE(v_reference, NEW.entry_id::text), v_debits, v_credits, v_debits - v_credits
      USING ERRCODE = 'LGR02';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_lines_entry_must_balance
  AFTER INSERT ON ledger_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_entry_balanced();

-- An entry with no lines at all would slip past the line-level trigger, so
-- close that hole from the entry side too.
CREATE FUNCTION ledger_assert_entry_has_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_lines int;
BEGIN
  SELECT COUNT(*) INTO v_lines FROM ledger_lines WHERE entry_id = NEW.id;

  IF v_lines = 0 THEN
    RAISE EXCEPTION 'journal entry % was committed with no lines', NEW.reference
      USING ERRCODE = 'LGR02';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_entries_must_have_lines
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_entry_has_lines();

-- ---------------------------------------------------------------------------
-- Invariant 2: history is append-only.
--
-- Posted financial history is never edited or deleted -- not to fix a typo,
-- not to "clean up" test data. A wrong entry is corrected by posting its
-- reverse, which leaves both the error and the correction visible in the
-- audit trail. Anything else destroys the one property an auditor cares about.
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    '% is append-only: % is not permitted. Post a reversing entry instead.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'LGR03';
END;
$$;

CREATE TRIGGER ledger_lines_are_immutable
  BEFORE UPDATE OR DELETE ON ledger_lines
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

CREATE TRIGGER journal_entries_are_immutable
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

-- ---------------------------------------------------------------------------
-- Reporting: trial balance.
--
-- The classic accounting proof. Summed across every account, debits must equal
-- credits -- if they ever do not, the ledger is corrupt and the service should
-- refuse to keep taking money. Exposed over the API and asserted after every
-- integration test.
-- ---------------------------------------------------------------------------

CREATE VIEW ledger_trial_balance AS
SELECT a.id       AS account_id,
       a.code,
       a.name,
       a.type,
       a.currency,
       a.normal_balance,
       b.total_debits,
       b.total_credits,
       b.balance,

       -- Restated into raw debit/credit columns, the way a trial balance is
       -- conventionally presented.
       --
       -- An account holding a *contra* balance -- negative in its own normal
       -- direction, which is exactly what the opening-balances equity account
       -- does once it has funded wallets -- is reported in the opposite
       -- column, as its absolute value. Reporting it as a negative figure in
       -- its own column would let the two totals cancel out and read as
       -- "balanced at zero", which is how a broken ledger passes its own audit.
       CASE
         WHEN a.normal_balance = 'DEBIT'  AND b.balance >= 0 THEN  b.balance
         WHEN a.normal_balance = 'CREDIT' AND b.balance <  0 THEN -b.balance
         ELSE 0
       END AS debit_balance,

       CASE
         WHEN a.normal_balance = 'CREDIT' AND b.balance >= 0 THEN  b.balance
         WHEN a.normal_balance = 'DEBIT'  AND b.balance <  0 THEN -b.balance
         ELSE 0
       END AS credit_balance,

       b.version,
       b.updated_at
  FROM accounts a
  JOIN account_balances b ON b.account_id = a.id;

-- Recomputes balances straight from the journal and compares them against the
-- maintained `account_balances` rows. Returns one row per account that
-- disagrees -- so an empty result set is the assertion passing.
CREATE FUNCTION ledger_detect_drift()
RETURNS TABLE (
  account_id       uuid,
  code             text,
  recorded_balance bigint,
  journal_balance  bigint,
  difference       bigint
)
LANGUAGE sql STABLE AS $$
  SELECT a.id,
         a.code,
         b.balance,
         COALESCE(j.journal_balance, 0),
         b.balance - COALESCE(j.journal_balance, 0)
    FROM accounts a
    JOIN account_balances b ON b.account_id = a.id
    LEFT JOIN (
      SELECT l.account_id,
             SUM(
               CASE WHEN l.direction = acc.normal_balance THEN l.amount ELSE -l.amount END
             ) AS journal_balance
        FROM ledger_lines l
        JOIN accounts acc ON acc.id = l.account_id
       GROUP BY l.account_id
    ) j ON j.account_id = a.id
   WHERE b.balance <> COALESCE(j.journal_balance, 0);
$$;
