import type { Sql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";
import { alpacaConfigured, getCalendar, getClock, getDailyBars, getSnapshots, QuoteProviderError } from "@/lib/quotes/alpaca";
import {
  backoffMs,
  carryForward,
  clockValid,
  extendedWindow,
  marketPhase,
  needsRefresh,
  nyDate,
  quotesFromSnapshots,
  RANGE_DAYS,
  rangesDue,
  sessionsFromCalendar,
  shiftDate,
  toProviderSymbol,
  withYearRanges,
  type SnapshotBar,
  type CacheState,
  type LiveQuote,
  type MarketClock,
  type MarketPhase,
} from "@/lib/quotes/live";

/**
 * Live quotes for a household's holdings, through ONE shared cache row per
 * scope (`live_quote_cache`, migration 016). Both people in a household read
 * the same row, so however many of them have Stash open, Alpaca is asked at
 * most once a minute per household while the market is open — and not at all
 * while nobody is looking. The rules are PURE in lib/quotes/live.ts.
 *
 * Keyed by the data scope `userId` like every table (invariant 1): a
 * household's tickers are its own business. ~1 call a minute per household
 * against Alpaca's 200 is ample.
 *
 * Concurrent requests in one server instance share one refresh (single
 * flight); two instances may rarely both refresh, which costs one extra call.
 * A failure keeps the last quotes, marks them stale and backs off — the
 * browser never drives a retry. Never throws: no quotes just means the
 * brokerage's prices, as before.
 */

export type MarketState = {
  open: boolean;
  phase: MarketPhase;
  /** Pre-market or after-hours trading is going on now: Net Worth keeps asking every minute. */
  extended: "pre" | "post" | null;
  nextOpen: string | null;
  nextClose: string | null;
};

export type LiveQuotesResult = {
  quotes: Record<string, LiveQuote>;
  market: MarketState | null;
  fetchedAt: string | null;
  /** The last refresh failed: these are older quotes. */
  stale: boolean;
};

type Row = {
  quotes: Record<string, LiveQuote> | null;
  symbols: string[] | null;
  clock: MarketClock | null;
  fetched_at: string | Date | null;
  fetched_open: boolean;
  failures: number;
  backoff_until: string | Date | null;
};

const inflight = new Map<string, Promise<void>>();

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : String(v));

async function readRow(sql: Sql, userId: string): Promise<Row | null> {
  const rows = (await sql`
    SELECT quotes, symbols, clock, fetched_at, fetched_open, failures, backoff_until
      FROM live_quote_cache WHERE user_id = ${userId}
  `) as Row[];
  return rows[0] ?? null;
}

/** The latest trading day among the cached quotes. */
function lastSession(row: Row | null): string | null {
  let best: string | null = null;
  for (const q of Object.values(row?.quotes ?? {})) if (q.sessionDate && (!best || q.sessionDate > best)) best = q.sessionDate;
  return best;
}

function stateOf(row: Row | null): CacheState | null {
  if (!row) return null;
  return {
    fetchedAt: iso(row.fetched_at),
    fetchedOpen: row.fetched_open === true,
    clock: row.clock,
    symbols: row.symbols ?? [],
    backoffUntil: iso(row.backoff_until),
    sessionDate: lastSession(row),
  };
}

async function refresh(sql: Sql, userId: string, wanted: string[], row: Row | null): Promise<void> {
  const now = Date.now();
  let calls = 0;
  try {
    // The clock only changes at an open or a close; between them, reuse it
    // (with the calendar's hours read alongside it).
    const cached = row?.clock && clockValid(row.clock, now) ? row.clock : null;
    let clock: MarketClock;
    if (cached) {
      clock = { ...cached, timestamp: new Date(now).toISOString() };
    } else {
      calls += 2;
      clock = await getClock();
      const today = nyDate(clock.timestamp);
      // Early closes (1:00 PM, after-hours to 5:00 PM). Without it, normal hours.
      const days = await getCalendar(shiftDate(today, -10), today).catch((err) => {
        console.error("quotes: calendar failed", err instanceof QuoteProviderError ? err.message : errorMessage(err));
        return null;
      });
      if (days) clock = { ...clock, sessions: sessionsFromCalendar(days) };
    }
    const today = nyDate(clock.timestamp);

    const symbols = Array.from(new Set(wanted.map(toProviderSymbol).filter((s): s is string => s !== null)));
    // The 52-week range: a year of daily bars, once a day per ticker.
    const due = rangesDue(wanted, row?.quotes, today);
    const dueSymbols = Array.from(new Set(due.map(toProviderSymbol).filter((s): s is string => s !== null)));
    calls += 2 * Math.ceil(symbols.length / 100);
    const [iex, delayed, year] = await Promise.all([
      getSnapshots(symbols, "iex"),
      // The official previous close. Its loss is survivable: IEX's own bars
      // stand in (one exchange's close, which can differ slightly).
      getSnapshots(symbols, "delayed_sip").catch((err) => {
        console.error("quotes: delayed feed failed", err instanceof QuoteProviderError ? err.message : errorMessage(err));
        return null;
      }),
      // Survivable too: yesterday's range stands in until tomorrow.
      dueSymbols.length === 0
        ? Promise.resolve(null)
        : getDailyBars(dueSymbols, shiftDate(today, -RANGE_DAYS)).catch((err) => {
            console.error("quotes: daily bars failed", err instanceof QuoteProviderError ? err.message : errorMessage(err));
            return null;
          }),
    ]);
    if (year) calls += year.calls;
    const yearBars: Record<string, SnapshotBar[]> | null = year?.bars ?? null;
    const quotes = withYearRanges(
      carryForward(quotesFromSnapshots(wanted, iex, delayed, clock), row?.quotes),
      row?.quotes,
      yearBars,
      due,
      today,
      iex,
      delayed,
    );

    await sql`
      INSERT INTO live_quote_cache (user_id, quotes, symbols, clock, fetched_at, fetched_open, failures, backoff_until, last_error)
      VALUES (${userId}::uuid, ${JSON.stringify(quotes)}::jsonb, ${wanted}::text[], ${JSON.stringify(clock)}::jsonb,
              now(), ${clock.is_open}, 0, NULL, ${delayed ? null : "delayed_feed_unavailable"})
      ON CONFLICT (user_id) DO UPDATE
        SET quotes = EXCLUDED.quotes, symbols = EXCLUDED.symbols, clock = EXCLUDED.clock,
            fetched_at = EXCLUDED.fetched_at, fetched_open = EXCLUDED.fetched_open,
            failures = 0, backoff_until = NULL, last_error = EXCLUDED.last_error, updated_at = now()
    `;
    // The budget check, in Vercel's logs: Alpaca calls per refresh.
    console.log("quotes: refreshed", JSON.stringify({ symbols: symbols.length, quoted: Object.keys(quotes).length, calls, open: clock.is_open }));
  } catch (err) {
    const status = err instanceof QuoteProviderError ? err.status : 0;
    const failures = (row?.failures ?? 0) + 1;
    // Wrong keys or a feed the plan doesn't allow won't fix themselves in seconds.
    const waitMs = status === 401 || status === 403 || status === 422 ? 600_000 : backoffMs(failures);
    const code = status ? `http_${status}` : "fetch_failed";
    console.error("quotes: refresh failed", err instanceof QuoteProviderError ? err.message : errorMessage(err));
    await sql`
      INSERT INTO live_quote_cache (user_id, failures, backoff_until, last_error)
      VALUES (${userId}::uuid, ${failures}, now() + make_interval(secs => ${waitMs / 1000}), ${code})
      ON CONFLICT (user_id) DO UPDATE
        SET failures = EXCLUDED.failures, backoff_until = EXCLUDED.backoff_until,
            last_error = EXCLUDED.last_error, updated_at = now()
    `.catch((e) => console.error("quotes: recording failure failed", errorMessage(e)));
  }
}

function marketOf(row: Row): MarketState | null {
  const clock = row.clock;
  if (!clock) return null;
  // A clock past its boundary has flipped (the cache is backing off).
  const now = Date.now();
  const current = clockValid(clock, now);
  const open = current ? clock.is_open : !clock.is_open;
  return {
    open,
    phase: open ? "open" : current ? marketPhase({ ...clock, timestamp: new Date(now).toISOString() }) : "closed",
    extended: current ? extendedWindow(open, clock.next_open ?? null, now, lastSession(row), clock.sessions) : null,
    nextOpen: clock.next_open ?? null,
    nextClose: clock.next_close ?? null,
  };
}

/**
 * Live quotes for these tickers (Plaid's spelling), refreshing the shared row
 * when it's due. Null when Alpaca isn't configured, there's nothing to quote,
 * or migration 016 hasn't run.
 */
export async function getLiveQuotes(sql: Sql, userId: string, tickers: string[]): Promise<LiveQuotesResult | null> {
  if (!alpacaConfigured()) return null;
  const wanted = Array.from(new Set(tickers.filter((t) => toProviderSymbol(t) !== null))).sort();
  if (wanted.length === 0) return null;

  try {
    let row = await readRow(sql, userId);
    if (needsRefresh(stateOf(row), wanted, Date.now())) {
      let pending = inflight.get(userId);
      if (!pending) {
        pending = refresh(sql, userId, wanted, row).finally(() => inflight.delete(userId));
        inflight.set(userId, pending);
      }
      await pending;
      row = await readRow(sql, userId);
    }
    if (!row) return null;
    const quotes: Record<string, LiveQuote> = {};
    for (const t of wanted) if (row.quotes?.[t]) quotes[t] = row.quotes[t];
    return { quotes, market: marketOf(row), fetchedAt: iso(row.fetched_at), stale: (row.failures ?? 0) > 0 };
  } catch (err) {
    console.error("quotes: unavailable", errorMessage(err));
    return null;
  }
}
