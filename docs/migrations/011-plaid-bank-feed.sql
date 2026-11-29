-- =====================================================================
-- Migration 011 — bank feed through Plaid
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run. Setup: docs/plaid-setup.md.
--
-- Plaid delivers each bank's POSTED transactions. Each one is stored as an
-- email_events row with `feed = 'plaid'` and runs through the same pipeline
-- as a Wells Fargo account-update line: "already recorded?" first, and only
-- news creates anything. Reusing email_events is what lets the To categorize
-- queue, the shadow report, Re-read and Needs a look work unchanged.
--
-- `feed` is set ONLY by the server's Plaid sync. The Gmail poller can't set
-- it, and its id validation rejects the ':' in a feed event's
-- `plaid:<transaction_id>` id, so no email can pose as a bank-feed line.
-- =====================================================================

-- One bank login connected through Plaid. Keyed on the data SCOPE: a bank
-- connection feeds the household's data, like an account does.
-- `connected_by` is the PERSON who signed in to the bank; the sync stops if
-- that person is no longer in this scope (removed from the household), so
-- someone's bank never keeps feeding a Stash they've left.
CREATE TABLE IF NOT EXISTS plaid_items (
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id                 UUID NOT NULL DEFAULT gen_random_uuid(),
  item_id            TEXT NOT NULL,          -- Plaid's id for the connection
  access_token_enc   TEXT NOT NULL,          -- AES-256-GCM with PLAID_TOKEN_KEY; '' once removed
  institution_id     TEXT,
  institution_name   TEXT,
  connected_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  -- Shadow: lines are read and decided, nothing is written (the email-sync
  -- convention). Each event remembers the mode it arrived in, so switching to
  -- live never backfills what arrived during shadow.
  mode               TEXT NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow', 'live')),
  -- Lines that POSTED before this day are never recorded: Reconcile already
  -- covers the past, and a backfill would re-create what was dismissed there.
  start_date         DATE NOT NULL,
  sync_cursor        TEXT,                   -- /transactions/sync position
  status             TEXT NOT NULL DEFAULT 'ok'
                       CHECK (status IN ('ok', 'login_required', 'error')),
  status_detail      TEXT,                   -- a Plaid error code, never a message body
  last_synced_at     TIMESTAMPTZ,
  sync_started_at    TIMESTAMPTZ,            -- a lease: one sync per item at a time
  sync_requested_at  TIMESTAMPTZ,            -- webhook throttle
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at         TIMESTAMPTZ,
  -- Which keys made this connection: the scope's own (plaid_credentials) or
  -- this deployment's. Its access token only works with that client_id.
  uses_own_keys      BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, item_id)
);
-- Plaid's webhook names only its item_id. Not UNIQUE on its own: every
-- unique constraint leads with user_id (invariant 1).
CREATE INDEX IF NOT EXISTS idx_plaid_items_item ON plaid_items (item_id);
ALTER TABLE plaid_items ADD COLUMN IF NOT EXISTS uses_own_keys BOOLEAN NOT NULL DEFAULT false;

-- Bring-your-own Plaid keys, one set per scope. This deployment's own keys
-- serve only PLAID_ALLOWED_EMAILS (the Trial plan allows 10 connections in
-- total), so anyone else connects with a free Plaid account of their own.
-- The secret is encrypted under PLAID_TOKEN_KEY, like an access token, and is
-- never returned by any route.
CREATE TABLE IF NOT EXISTS plaid_credentials (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  client_id  TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  env        TEXT NOT NULL DEFAULT 'production' CHECK (env IN ('production', 'sandbox')),
  set_by     UUID REFERENCES users(id) ON DELETE SET NULL,   -- the person; display only
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The accounts under one connection, and which Stash account each feeds.
-- financial_account_id NULL and skip false = not decided yet: its lines wait
-- (status 'received') until a person picks. No FK to financial_accounts, like
-- every other account reference; the API checks the account is live and in
-- scope, and a line for a since-deleted account waits again.
CREATE TABLE IF NOT EXISTS plaid_accounts (
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id           TEXT NOT NULL,        -- Plaid's account_id
  plaid_item_id        UUID NOT NULL,        -- plaid_items.id
  name                 TEXT,
  official_name        TEXT,
  mask                 TEXT,
  type                 TEXT,
  subtype              TEXT,
  financial_account_id UUID,
  skip                 BOOLEAN NOT NULL DEFAULT false,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_plaid_accounts_item ON plaid_accounts (user_id, plaid_item_id);

ALTER TABLE email_events ADD COLUMN IF NOT EXISTS feed TEXT;
ALTER TABLE email_events ADD COLUMN IF NOT EXISTS feed_item_id UUID;
ALTER TABLE email_events ADD COLUMN IF NOT EXISTS feed_account_id TEXT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_events_feed_check') THEN
    ALTER TABLE email_events ADD CONSTRAINT email_events_feed_check CHECK (feed IN ('plaid'));
  END IF;
END $$;
-- Lines waiting for a person to say which Stash account a bank account feeds.
CREATE INDEX IF NOT EXISTS idx_email_events_feed_waiting
  ON email_events (user_id, feed_account_id)
  WHERE feed IS NOT NULL AND status = 'received';
