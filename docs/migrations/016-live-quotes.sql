-- =====================================================================
-- Migration 016 — live prices for investment holdings
-- =====================================================================
-- Run once against a database created from an earlier version of
-- docs/neon-setup.sql. Safe to re-run.
--
-- While someone has Net Worth open during market hours, stocks and ETFs are
-- priced live from Alpaca (lib/quotes/). One row per household caches the
-- latest quotes, so both people share one fetch a minute at most, and the
-- market clock, so nothing is fetched while the market is closed and the
-- quotes are already current.
--
--   quotes        ticker → { price, prevClose, sessionDate, … } (lib/quotes/live.ts LiveQuote)
--   symbols       the tickers those quotes were fetched for
--   clock         Alpaca's market clock: open now? next open / close
--   fetched_open  whether the market was open at that fetch (one more after the close)
--   failures, backoff_until, last_error   a failing provider is left alone a while
-- =====================================================================

CREATE TABLE IF NOT EXISTS live_quote_cache (
  user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  quotes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  symbols       TEXT[] NOT NULL DEFAULT '{}',
  clock         JSONB,
  fetched_at    TIMESTAMPTZ,
  fetched_open  BOOLEAN NOT NULL DEFAULT false,
  failures      INTEGER NOT NULL DEFAULT 0,
  backoff_until TIMESTAMPTZ,
  last_error    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
