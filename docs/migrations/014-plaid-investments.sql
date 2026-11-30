-- =====================================================================
-- Migration 014 — investment holdings from the bank feed
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run.
--
-- A brokerage connected through Plaid (Fidelity, …) shows each account's
-- holdings on Net Worth: what's held, its price and value, gain against cost
-- basis, and the change since the previous price. Investment accounts never
-- feed the budget; their balances work like any bank's.
--
-- On plaid_items, the holdings fetch's own state (lib/plaid/holdings.ts):
--   investments_status        NULL (never tried) | ok | not_ready |
--                             consent_required | unavailable | login_required | error
--   investments_detail        the Plaid error code behind that state
--   investments_requested_at  the throttle: when Stash last asked
--   investments_synced_at     when holdings were last stored
--
-- New tables, every key led by user_id (invariant 1):
--   plaid_securities          what each holding is (ticker, name, type)
--   plaid_holdings            what each account holds now; replaced per fetch
--   plaid_security_prices     one price per security per price date — the
--                             history the day's change is measured against
--   plaid_investment_values   each account's value per day, collected from
--                             now on (Plaid has no history to backfill it)
-- =====================================================================

ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS investments_status       TEXT;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS investments_detail       TEXT;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS investments_requested_at TIMESTAMPTZ;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS investments_synced_at    TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS plaid_securities (
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  security_id       TEXT NOT NULL,          -- Plaid's security_id
  ticker            TEXT,
  name              TEXT,
  type              TEXT,                   -- equity, etf, mutual fund, cash, …
  is_cash           BOOLEAN NOT NULL DEFAULT false,
  close_price       NUMERIC(20,6),
  close_price_as_of DATE,
  currency          TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, security_id)
);

CREATE TABLE IF NOT EXISTS plaid_holdings (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id  TEXT NOT NULL,                -- plaid_accounts.account_id
  security_id TEXT NOT NULL,
  quantity    NUMERIC(24,8) NOT NULL,
  price       NUMERIC(20,6),
  price_date  DATE,
  value       NUMERIC(14,2),
  cost_basis  NUMERIC(14,2),
  currency    TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, account_id, security_id)
);

CREATE TABLE IF NOT EXISTS plaid_security_prices (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  security_id TEXT NOT NULL,
  price_date  DATE NOT NULL,
  price       NUMERIC(20,6) NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, security_id, price_date)
);

CREATE TABLE IF NOT EXISTS plaid_investment_values (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  value_date DATE NOT NULL,
  value      NUMERIC(14,2) NOT NULL,
  cost_basis NUMERIC(14,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, account_id, value_date)
);
