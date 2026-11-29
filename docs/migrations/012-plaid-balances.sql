-- =====================================================================
-- Migration 012 — account balances from the bank feed
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run.
--
-- What Plaid last saw each account's balance to be, stored on every sync
-- (and on each Settings visit) so the dashboard, Reconcile and Net worth
-- can show it without calling Plaid on every page load. An account fed by
-- a connection takes its balance from here (services/accountBalancesService.ts
-- `computeAccountBalances`); every other account is built from statements
-- and logged entries exactly as before.
--
-- `balance_current` is the bank's own sign: a card or loan's is what's
-- OWED (positive). lib/plaid/balances.ts turns it into Stash's sign.
-- `balance_as_of` is Plaid's own update time when the bank gives one,
-- else when Stash fetched it.
-- =====================================================================

ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_current   NUMERIC(14,2);
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_available NUMERIC(14,2);
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_limit     NUMERIC(14,2);
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_currency  TEXT;
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_as_of     TIMESTAMPTZ;
