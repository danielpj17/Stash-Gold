-- =====================================================================
-- Migration 017 — brokerages that connect for investments only
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Run it BEFORE deploying the code
-- that reads it: the sync and the connect flow both use the column.
--
-- Settings → Bank connections can now connect a brokerage for Investments
-- alone (Robinhood, Schwab, Vanguard, …: Plaid lists a brokerage only if it
-- has every product asked for, and many have no transactions). Such a
-- connection has nothing for /transactions/sync or /transactions/refresh.
--
--   products   Plaid's products for the connection (/accounts/get item.products).
--              NULL = made before this migration, which was always for
--              transactions (lib/plaid/client.ts readsTransactions).
-- =====================================================================

ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS products TEXT[];
