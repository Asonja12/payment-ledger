-- ===========================================================================
-- 0003_system_accounts
--
-- The platform's own chart of accounts for NGN. User wallets are created on
-- demand; these are the counterparties every user-facing movement posts
-- against.
--
--   ASSET      system:asset:psp:*        Money we actually hold at the PSP.
--                                        Debited when a customer funds,
--                                        credited when we pay one out.
--
--   LIABILITY  system:liability:payouts  Value that has left a customer wallet
--                                        but has not yet settled at the bank.
--                                        Sits here for exactly as long as the
--                                        payout is in flight.
--
--   REVENUE    system:revenue:fees       What the platform keeps.
--
--   EXPENSE    system:expense:psp_fees   What the PSP charges us.
--
--   EQUITY     system:equity:opening     Counterparty for opening balances and
--                                        manual adjustments.
--
-- `allows_negative_balance` is true for the clearing and P&L accounts: a
-- revenue account legitimately goes negative under net refunds, and blocking a
-- settlement because an internal float dipped would turn an accounting
-- question into an outage. It is deliberately FALSE for payouts-in-flight,
-- where a negative balance can only mean a payout settled twice -- exactly the
-- bug worth failing loudly on.
-- ===========================================================================

INSERT INTO accounts (code, name, type, currency, is_system, allows_negative_balance, metadata)
VALUES
  ('system:asset:psp:paystack:NGN',
   'Paystack settlement balance (NGN)',
   'ASSET', 'NGN', true, true,
   '{"provider":"paystack","role":"settlement"}'::jsonb),

  ('system:asset:psp:flutterwave:NGN',
   'Flutterwave settlement balance (NGN)',
   'ASSET', 'NGN', true, true,
   '{"provider":"flutterwave","role":"settlement"}'::jsonb),

  ('system:liability:payouts_pending:NGN',
   'Payouts in flight (NGN)',
   'LIABILITY', 'NGN', true, false,
   '{"role":"clearing"}'::jsonb),

  ('system:revenue:fees:NGN',
   'Platform fee revenue (NGN)',
   'REVENUE', 'NGN', true, true,
   '{"role":"revenue"}'::jsonb),

  ('system:expense:psp_fees:NGN',
   'Payment provider fees (NGN)',
   'EXPENSE', 'NGN', true, true,
   '{"role":"expense"}'::jsonb),

  ('system:equity:opening_balances:NGN',
   'Opening balances and adjustments (NGN)',
   'EQUITY', 'NGN', true, true,
   '{"role":"equity"}'::jsonb)
ON CONFLICT (code) DO NOTHING;
