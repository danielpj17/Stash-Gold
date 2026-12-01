import type { Sql } from "@/lib/db";
import { loadScopeTimezone } from "@/lib/email/context";
import { localDate } from "@/lib/email/occurredAt";
import { errorMessage } from "@/lib/logError";
import { storeBalances } from "@/lib/plaid/balances";
import { getInvestmentHoldings, PlaidApiError, type PlaidCreds } from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
import {
  HOLDINGS_RETRY_MINUTES,
  investmentsStateForError,
  readHoldings,
  summarizeInvestments,
  type InvestmentsState,
  type InvestmentsSummary,
  type PlaidHoldingsResponse,
} from "@/lib/plaid/investments";
import { decryptToken } from "@/lib/plaid/tokenCrypto";
import { quotesLive } from "@/lib/quotes/live";
import { getLiveQuotes, type MarketState } from "@/lib/quotes/service";

/**
 * Investment holdings: fetched from Plaid, stored, and loaded for Net Worth
 * (migration 014). The arithmetic is PURE in lib/plaid/investments.ts.
 *
 * Only a connection with an investment account (not "Don't import") is
 * asked, so a bank connection never touches Investments. When:
 *   - every sync and every scheduled check (lib/plaid/sync.ts, refresh.ts),
 *     throttled per connection by `investments_requested_at` to
 *     HOLDINGS_RETRY_MINUTES for its last state — hourly when healthy;
 *   - Plaid's HOLDINGS webhook, Sync now and "Allow holdings" (`force`),
 *     at most every FORCED_MIN_SECONDS.
 *
 * The throttle is claimed atomically, so overlapping callers never fetch
 * twice. A refusal is the fetch's own state (`investments_status`), never the
 * connection's `status`: a brokerage that hasn't shared holdings is still a
 * working connection.
 *
 * Every query filters on the scope `userId` (invariant 1), except finding a
 * connection by Plaid's item_id for the webhook — which then asks Plaid with
 * Stash's own secret, exactly like lib/plaid/sync.ts. NEVER log a response.
 */

/** A person's ask (Sync now, Allow holdings) or Plaid's webhook: at most this often. */
const FORCED_MIN_SECONDS = 30;
/** Prices older than this can't be anyone's "previous price". */
const PRICE_WINDOW_DAYS = 21;

export type HoldingsOutcome = InvestmentsState | "skipped";

type Claimed = { access_token_enc: string; uses_own_keys: boolean };

async function claim(sql: Sql, userId: string, itemRowId: string, force: boolean): Promise<Claimed | null> {
  const m = HOLDINGS_RETRY_MINUTES;
  const rows = (await sql`
    UPDATE plaid_items i
       SET investments_requested_at = now()
      FROM users u
     WHERE i.user_id = ${userId} AND i.id = ${itemRowId}::uuid
       AND i.removed_at IS NULL
       AND i.access_token_enc <> ''
       AND i.status <> 'login_required'
       AND u.id = i.connected_by
       AND COALESCE(u.data_owner_id, u.id) = i.user_id
       AND EXISTS (SELECT 1 FROM plaid_accounts pa
                    WHERE pa.user_id = i.user_id AND pa.plaid_item_id = i.id
                      AND pa.type = 'investment' AND NOT pa.skip)
       AND (i.investments_requested_at IS NULL OR i.investments_requested_at < now() - make_interval(secs =>
             CASE WHEN ${force}::boolean THEN ${FORCED_MIN_SECONDS}::int
                  ELSE 60 * CASE i.investments_status
                              WHEN 'ok' THEN ${m.ok}::int
                              WHEN 'not_ready' THEN ${m.not_ready}::int
                              WHEN 'consent_required' THEN ${m.consent_required}::int
                              WHEN 'unavailable' THEN ${m.unavailable}::int
                              WHEN 'login_required' THEN ${m.login_required}::int
                              ELSE ${m.error}::int
                            END
             END))
    RETURNING i.access_token_enc, i.uses_own_keys
  `) as Claimed[];
  return rows[0] ?? null;
}

async function record(sql: Sql, userId: string, itemRowId: string, state: InvestmentsState, detail: string | null) {
  await sql`
    UPDATE plaid_items SET investments_status = ${state}, investments_detail = ${detail}
     WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
  `.catch((err) => console.error("plaid: recording holdings state failed", errorMessage(err)));
}

/** Plaid's response → the four tables, in one transaction. */
async function storeHoldings(sql: Sql, userId: string, itemRowId: string, res: PlaidHoldingsResponse): Promise<void> {
  const known = (await sql`
    SELECT account_id FROM plaid_accounts
     WHERE user_id = ${userId} AND plaid_item_id = ${itemRowId}::uuid AND type = 'investment'
  `) as Array<{ account_id: string }>;
  const accountIds = known.map((r) => String(r.account_id));
  const today = localDate(new Date().toISOString(), await loadScopeTimezone(sql, userId));
  const { holdings, securities, prices, closes, values } = readHoldings(res, { today, accountIds: new Set(accountIds) });

  await sql.transaction([
    sql`
      INSERT INTO plaid_securities (user_id, security_id, ticker, name, type, is_cash, close_price, close_price_as_of, currency)
      SELECT ${userId}::uuid, s.security_id, s.ticker, s.name, s.type, s.is_cash, s.close_price, s.close_price_as_of, s.currency
        FROM unnest(
          ${securities.map((s) => s.securityId)}::text[], ${securities.map((s) => s.ticker)}::text[],
          ${securities.map((s) => s.name)}::text[], ${securities.map((s) => s.type)}::text[],
          ${securities.map((s) => s.isCash)}::boolean[], ${securities.map((s) => s.closePrice)}::numeric[],
          ${securities.map((s) => s.closePriceAsOf)}::date[], ${securities.map((s) => s.currency)}::text[]
        ) AS s(security_id, ticker, name, type, is_cash, close_price, close_price_as_of, currency)
      ON CONFLICT (user_id, security_id) DO UPDATE
        SET ticker = EXCLUDED.ticker, name = EXCLUDED.name, type = EXCLUDED.type, is_cash = EXCLUDED.is_cash,
            close_price = EXCLUDED.close_price, close_price_as_of = EXCLUDED.close_price_as_of,
            currency = EXCLUDED.currency, updated_at = now()
    `,
    // What each account holds now: a sold position disappears.
    sql`DELETE FROM plaid_holdings WHERE user_id = ${userId} AND account_id = ANY(${accountIds}::text[])`,
    sql`
      INSERT INTO plaid_holdings (user_id, account_id, security_id, quantity, price, price_date, value, cost_basis, currency)
      SELECT ${userId}::uuid, h.account_id, h.security_id, h.quantity, h.price, h.price_date, h.value, h.cost_basis, h.currency
        FROM unnest(
          ${holdings.map((h) => h.accountId)}::text[], ${holdings.map((h) => h.securityId)}::text[],
          ${holdings.map((h) => h.quantity)}::numeric[], ${holdings.map((h) => h.price)}::numeric[],
          ${holdings.map((h) => h.priceDate)}::date[], ${holdings.map((h) => h.value)}::numeric[],
          ${holdings.map((h) => h.costBasis)}::numeric[], ${holdings.map((h) => h.currency)}::text[]
        ) AS h(account_id, security_id, quantity, price, price_date, value, cost_basis, currency)
    `,
    sql`
      INSERT INTO plaid_security_prices (user_id, security_id, price_date, price)
      SELECT ${userId}::uuid, p.security_id, p.price_date, p.price
        FROM unnest(
          ${prices.map((p) => p.securityId)}::text[], ${prices.map((p) => p.priceDate)}::date[],
          ${prices.map((p) => p.price)}::numeric[]
        ) AS p(security_id, price_date, price)
      ON CONFLICT (user_id, security_id, price_date) DO UPDATE SET price = EXCLUDED.price, updated_at = now()
    `,
    // Plaid's own earlier close: the day's change from the first fetch on.
    // Never over a price the brokerage gave for that date.
    sql`
      INSERT INTO plaid_security_prices (user_id, security_id, price_date, price)
      SELECT ${userId}::uuid, p.security_id, p.price_date, p.price
        FROM unnest(
          ${closes.map((p) => p.securityId)}::text[], ${closes.map((p) => p.priceDate)}::date[],
          ${closes.map((p) => p.price)}::numeric[]
        ) AS p(security_id, price_date, price)
      ON CONFLICT (user_id, security_id, price_date) DO NOTHING
    `,
    sql`
      INSERT INTO plaid_investment_values (user_id, account_id, value_date, value, cost_basis)
      SELECT ${userId}::uuid, v.account_id, v.value_date, v.value, v.cost_basis
        FROM unnest(
          ${values.map((v) => v.accountId)}::text[], ${values.map((v) => v.valueDate)}::date[],
          ${values.map((v) => v.value)}::numeric[], ${values.map((v) => v.costBasis)}::numeric[]
        ) AS v(account_id, value_date, value, cost_basis)
      ON CONFLICT (user_id, account_id, value_date) DO UPDATE
        SET value = EXCLUDED.value, cost_basis = EXCLUDED.cost_basis, updated_at = now()
    `,
    sql`
      UPDATE plaid_items
         SET investments_status = 'ok', investments_detail = NULL, investments_synced_at = now()
       WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
    `,
  ]);
}

/**
 * Fetch and store one connection's holdings, if it has investment accounts
 * and is due. Never throws: holdings are never worth failing a sync. Returns
 * what happened, "skipped" when it wasn't due (or has no investment account).
 */
export async function refreshHoldings(
  sql: Sql,
  userId: string,
  itemRowId: string,
  opts: { force?: boolean; creds?: PlaidCreds } = {},
): Promise<HoldingsOutcome> {
  let claimed: Claimed | null;
  try {
    claimed = await claim(sql, userId, itemRowId, opts.force === true);
  } catch (err) {
    // Migration 014 not applied yet, or the database: nothing to do.
    console.error("plaid: holdings claim failed", errorMessage(err));
    return "skipped";
  }
  if (!claimed) return "skipped";

  try {
    const creds = opts.creds ?? (await credentialsForItem(sql, userId, claimed.uses_own_keys === true));
    if (!creds) {
      await record(sql, userId, itemRowId, "error", "no_plaid_keys");
      return "error";
    }
    const res = await getInvestmentHoldings(creds, decryptToken(claimed.access_token_enc));
    await storeHoldings(sql, userId, itemRowId, res);
    // The same response carries every account's balance: free and fresh.
    await storeBalances(sql, userId, res.accounts ?? []);
    return "ok";
  } catch (err) {
    const code = err instanceof PlaidApiError ? err.errorCode : null;
    const state = investmentsStateForError(code);
    console.error("plaid: holdings fetch failed", code ?? errorMessage(err));
    await record(sql, userId, itemRowId, state, code ?? "holdings_failed");
    // Needing to sign in again is the connection's state, not just holdings':
    // Settings then offers "Sign in again" (a brokerage-only connection has no
    // transactions sync to notice it).
    if (state === "login_required") {
      await sql`
        UPDATE plaid_items SET status = 'login_required', status_detail = ${code}
         WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
      `.catch((e) => console.error("plaid: recording sign-in state failed", errorMessage(e)));
    }
    return state;
  }
}

/** Plaid's HOLDINGS webhook named an item_id: a hint, so ask Plaid (throttled). */
export async function refreshHoldingsForWebhook(sql: Sql, plaidItemId: string): Promise<number> {
  const rows = (await sql`
    SELECT user_id, id FROM plaid_items WHERE item_id = ${plaidItemId} AND removed_at IS NULL
  `) as Array<{ user_id: string; id: string }>;
  for (const r of rows) await refreshHoldings(sql, String(r.user_id), String(r.id), { force: true });
  return rows.length;
}

// ---- Net Worth --------------------------------------------------------------------

export type InvestmentConnection = {
  itemId: string;
  institution: string;
  state: InvestmentsState | null;
  detail: string | null;
  syncedAt: string | null;
};

/** Live prices' state, when they were asked for and are configured (lib/quotes/service.ts). */
export type LiveState = { market: MarketState | null; fetchedAt: string | null; stale: boolean };

export type InvestmentsPayload = InvestmentsSummary & { connections: InvestmentConnection[]; live: LiveState | null };

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v);

/**
 * This scope's investment accounts, holdings and day's change, for Net Worth.
 * Every investment account of a live connection that isn't "Don't import",
 * whether or not it feeds a Stash account (`linkedAccountId` says which, so
 * Net Worth counts each dollar once). Throws before migration 014.
 *
 * `live`: also price the stocks and ETFs held from live quotes (Net Worth,
 * while open). Mutual funds and cash keep the brokerage's price. Without
 * Alpaca configured, or on any quote failure, the brokerage's prices stand.
 */
export async function loadInvestments(sql: Sql, userId: string, opts: { live?: boolean } = {}): Promise<InvestmentsPayload> {
  const [accounts, holdings, securities, prices, items] = (await Promise.all([
    sql`
      SELECT pa.account_id, pa.plaid_item_id, i.institution_name,
             COALESCE(pa.name, pa.official_name, 'Account') AS name, pa.mask, pa.subtype,
             pa.balance_current, pa.balance_currency, pa.balance_as_of, f.id AS linked_account_id
        FROM plaid_accounts pa
        JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id AND i.removed_at IS NULL
        LEFT JOIN financial_accounts f
          ON f.user_id = pa.user_id AND f.id = pa.financial_account_id AND f.deleted_at IS NULL
       WHERE pa.user_id = ${userId} AND pa.type = 'investment' AND NOT pa.skip
    `,
    sql`
      SELECT account_id, security_id, quantity, price, to_char(price_date, 'YYYY-MM-DD') AS price_date, value, cost_basis
        FROM plaid_holdings WHERE user_id = ${userId}
    `,
    sql`SELECT security_id, ticker, name, type, is_cash FROM plaid_securities WHERE user_id = ${userId}`,
    sql`
      SELECT security_id, to_char(price_date, 'YYYY-MM-DD') AS price_date, price
        FROM plaid_security_prices
       WHERE user_id = ${userId} AND price_date > (now() - make_interval(days => ${PRICE_WINDOW_DAYS}))::date
    `,
    sql`
      SELECT i.id, i.institution_name, i.investments_status, i.investments_detail, i.investments_synced_at
        FROM plaid_items i
       WHERE i.user_id = ${userId} AND i.removed_at IS NULL
         AND EXISTS (SELECT 1 FROM plaid_accounts pa
                      WHERE pa.user_id = i.user_id AND pa.plaid_item_id = i.id
                        AND pa.type = 'investment' AND NOT pa.skip)
       ORDER BY i.created_at ASC
    `,
  ])) as Array<Array<Record<string, unknown>>>;

  const storedSecurities = securities.map((s) => ({
    securityId: String(s.security_id),
    ticker: (s.ticker as string | null) ?? null,
    name: (s.name as string | null) ?? null,
    type: (s.type as string | null) ?? null,
    isCash: s.is_cash === true,
  }));

  // Live quotes for the stocks and ETFs this household holds, from the shared cache.
  let live: Awaited<ReturnType<typeof getLiveQuotes>> = null;
  if (opts.live) {
    const accountIds = new Set(accounts.map((a) => String(a.account_id)));
    const held = new Set(holdings.filter((h) => accountIds.has(String(h.account_id))).map((h) => String(h.security_id)));
    const tickers = storedSecurities
      .filter((s) => held.has(s.securityId) && quotesLive(s))
      .map((s) => (s.ticker as string).trim().toUpperCase());
    live = await getLiveQuotes(sql, userId, tickers);
  }

  const summary = summarizeInvestments({
    live: live?.quotes,
    accounts: accounts.map((a) => {
      // Stash has no currency conversion: a non-USD balance isn't summed.
      const usd = !a.balance_currency || a.balance_currency === "USD";
      return {
        accountId: String(a.account_id),
        itemId: String(a.plaid_item_id),
        institution: (a.institution_name as string | null) ?? null,
        name: String(a.name),
        mask: (a.mask as string | null) ?? null,
        subtype: (a.subtype as string | null) ?? null,
        balance: usd ? num(a.balance_current) : null,
        balanceAsOf: iso(a.balance_as_of),
        linkedAccountId: a.linked_account_id ? String(a.linked_account_id) : null,
      };
    }),
    holdings: holdings
      .filter((h) => num(h.quantity) !== null)
      .map((h) => ({
        accountId: String(h.account_id),
        securityId: String(h.security_id),
        quantity: num(h.quantity) as number,
        price: num(h.price),
        priceDate: (h.price_date as string | null) ?? null,
        value: num(h.value),
        costBasis: num(h.cost_basis),
      })),
    securities: storedSecurities,
    prices: prices
      .filter((p) => num(p.price) !== null)
      .map((p) => ({ securityId: String(p.security_id), priceDate: String(p.price_date), price: num(p.price) as number })),
  });

  return {
    ...summary,
    connections: items.map((i) => ({
      itemId: String(i.id),
      institution: (i.institution_name as string | null) ?? "Brokerage",
      state: (i.investments_status as InvestmentsState | null) ?? null,
      detail: (i.investments_detail as string | null) ?? null,
      syncedAt: iso(i.investments_synced_at),
    })),
    live: live ? { market: live.market, fetchedAt: live.fetchedAt, stale: live.stale } : null,
  };
}
