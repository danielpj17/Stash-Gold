-- =====================================================================
-- Migration 015 — email sync: an "Off" mode
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Plan of record: docs/email-sync-plan.md.
--
-- Email sync can now be switched off beside shadow and live: the poller keeps
-- running, but /api/ingest/email answers 200 and stores nothing, so the
-- Gmail message is labelled processed and never comes back. For trying the
-- app on the Plaid bank feed alone. Only the SETTING gains a value:
-- email_events.mode_at_receipt is unchanged, because nothing is stored while
-- off.
-- =====================================================================

ALTER TABLE email_sync_settings DROP CONSTRAINT IF EXISTS email_sync_settings_mode_check;
ALTER TABLE email_sync_settings
  ADD CONSTRAINT email_sync_settings_mode_check CHECK (mode IN ('shadow', 'live', 'off'));
