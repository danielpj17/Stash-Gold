-- =====================================================================
-- Migration 020 — Splitting a purchase across categories
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Before it runs, every purchase
-- counts whole in its one category and saving a split is refused.
--
-- A split never changes the transaction: the row keeps its one amount, so
-- alert dedupe, follow-ups, the bank feed, Reconcile and balances see what
-- they always did. These lines only carve pieces out of it for the budget;
-- the row's own category keeps the rest (lib/splits.ts).
--
--   position   display order, 0-based
--   category   an expense category, never the row's own (that's the rest)
--
-- Deleting the transaction deletes its lines.
-- =====================================================================

CREATE TABLE IF NOT EXISTS transaction_splits (
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  position       SMALLINT NOT NULL,
  category       TEXT NOT NULL,
  amount         NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, transaction_id, position)
);
