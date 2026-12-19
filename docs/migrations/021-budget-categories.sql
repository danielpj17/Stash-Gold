-- =====================================================================
-- Migration 021 — Each household's own budget categories
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Until it runs, every household sees
-- the 16 built-in categories, exactly as before, and editing them is refused.
--
-- Nothing is copied here. The first time a household's categories are read
-- (lib/categoriesDb.ts) they are created: the 16 Stash always had for a
-- household that already has transactions, a budget or merchant rules —
-- plus, archived, any other name its old rows used — and a short generic set
-- for a new one.
--
-- Category NAMES stay the stored key everywhere they already were
-- (transactions.category, transaction_splits.category, merchants.category /
-- shortlist / default_category, budget_store.data, reconciliation_merchant_
-- memory.sheet_category). A rename rewrites them, for one household, in one
-- transaction. This table only says which names exist and how each behaves.
--
--   color        the dot, bar and ring slice
--   sort_order   the order every list shows (drag to reorder)
--   archived_at  hidden from pickers and new budgets; past months keep it
--   tips         a final amount may be a tip above the swipe (Eating Out)
--   gas_holds    a pump's pre-authorization is replaced by the fill-up (Gas)
--   cash_flow    Net Worth's cash-flow tile: 'spending', 'investing'
--                (Investments) or 'none' (Tithing: neither)
--
-- budget_category_undo keeps what one delete-and-move changed, so Undo can
-- put it back. Only the latest per household is kept.
-- =====================================================================

CREATE TABLE IF NOT EXISTS budget_categories (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id          UUID NOT NULL,
  name        TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 40),
  color       TEXT NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  archived_at TIMESTAMPTZ,
  tips        BOOLEAN NOT NULL DEFAULT false,
  gas_holds   BOOLEAN NOT NULL DEFAULT false,
  cash_flow   TEXT NOT NULL DEFAULT 'spending'
                CHECK (cash_flow IN ('spending', 'investing', 'none')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
-- One of each name per household, case-insensitively ("gas" and "Gas" would
-- be two budget lines for one thing). Archived rows keep their name.
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_categories_name
  ON budget_categories (user_id, lower(name));

CREATE TABLE IF NOT EXISTS budget_category_undo (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id         UUID NOT NULL,
  snapshot   JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
