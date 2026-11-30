-- =====================================================================
-- Migration 013 — checking each bank on a schedule
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run.
--
-- Plaid checks a bank for new transactions on its own schedule (1–4 times
-- a day). /transactions/refresh asks it to check NOW. Stash asks every 15
-- minutes (GitHub Actions → /api/plaid/tick) and when someone opens the app
-- (lib/plaid/refresh.ts); what Plaid finds arrives through the webhook.
--
--   auto_refresh            the connection's switch (default on). Off for a
--                           Plaid plan that bills each check.
--   refresh_requested_at    the throttle: when Stash last asked.
--   refresh_unsupported_at  the bank refused on-demand checks (Capital One
--                           credit cards: PRODUCTS_NOT_SUPPORTED). Retried
--                           weekly; Plaid's own schedule still applies.
--   refresh_detail          the error code that refusal came with.
--   bank_updated_at         when Plaid last got data from the bank itself
--                           (/item/get status.transactions.last_successful_update):
--                           each bank's real update rhythm, for Sync status.
-- =====================================================================

ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS auto_refresh           BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS refresh_requested_at   TIMESTAMPTZ;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS refresh_unsupported_at TIMESTAMPTZ;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS refresh_detail         TEXT;
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS bank_updated_at        TIMESTAMPTZ;
