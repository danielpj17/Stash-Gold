-- =====================================================================
-- Migration 019 — Net Worth: a daily snapshot per household
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Before it runs, Net Worth's chart is
-- rebuilt from statements, bank-feed lines and logged entries alone, and the
-- scheduler skips the snapshot.
--
-- The scheduler (/api/plaid/tick, every 15 minutes) refreshes today's row at
-- most hourly, so each day keeps its last figures (lib/netWorth/server.ts).
--
--   snapshot_date   the household's own calendar day (users.timezone)
--   liabilities     what's owed, positive
--   items           item key → { "b": bucket, "v": contribution }:
--                   acct:<account id>, plaid:<investment account id>,
--                   asset:<id>, liability:<id> (lib/netWorth/items.ts)
-- =====================================================================

CREATE TABLE IF NOT EXISTS net_worth_snapshots (
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshot_date DATE NOT NULL,
  net_worth     NUMERIC(14,2) NOT NULL,
  cash          NUMERIC(14,2) NOT NULL,
  investments   NUMERIC(14,2) NOT NULL,
  physical      NUMERIC(14,2) NOT NULL,
  liabilities   NUMERIC(14,2) NOT NULL,
  items         JSONB NOT NULL DEFAULT '{}'::jsonb,
  taken_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, snapshot_date)
);
