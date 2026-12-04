-- =====================================================================
-- Migration 018 — email sync: a Venmo payer whose payments are Income
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. The code reads the column through
-- to_jsonb, so ingest keeps working before this runs (the switch reads as
-- off); only saving the switch under Rules → Money in needs it.
--
-- Money someone sends you on Venmo is a transfer from "Other" into that
-- Venmo account (a payback: the balance moves, the budget doesn't). Someone
-- who pays you a wage through Venmo is different: their payments are Income.
--
--   money_in_as_income   true = this person's Venmo payments to you are
--                        recorded as Income on that Venmo account, described
--                        by the merchant's name. Set by hand, never inferred.
--                        Past rows are not changed.
-- =====================================================================

ALTER TABLE merchants ADD COLUMN IF NOT EXISTS money_in_as_income BOOLEAN NOT NULL DEFAULT false;
