/**
 * Live prices for investment holdings — PURE, so every rule here is
 * unit-tested (lib/quotes/live.test.ts). The provider calls and the cache are
 * lib/quotes/alpaca.ts and lib/quotes/service.ts.
 *
 * "Today" is measured the way brokerages measure it (Fidelity's "since
 * close"): shares × (price − the PREVIOUS SESSION'S CLOSE). The previous close
 * comes from the provider's own daily bars, never from Plaid, which can be a
 * session behind (on a Monday evening it still carried Friday's close).
 *
 * The market's phase decides which price counts (all times America/New_York;
 * the provider's clock knows holidays and early closes):
 *   - OPEN: the latest regular-session trade. IEX (real time, one exchange)
 *     unless it's over 5 minutes old and the consolidated feed (15 minutes
 *     delayed, every exchange) has a newer one. A pre-market trade never
 *     counts. No trade yet today → the previous close, so today is $0.
 *   - CLOSED, after a session today: that session's close.
 *   - CLOSED otherwise (pre-market, weekend, holiday): the LAST session's
 *     close and its move, labelled with its date — never a made-up $0.
 *     A daily bar a pre-market trade has already started for today is
 *     ignored. When the bars don't reach back far enough to know the
 *     session before, the move is unknown (null), never guessed.
 */

export type SnapshotTrade = { p?: number | null; t?: string | null };
export type SnapshotBar = { t?: string | null; o?: number; h?: number; l?: number; c?: number | null; v?: number };
export type Snapshot = {
  latestTrade?: SnapshotTrade | null;
  dailyBar?: SnapshotBar | null;
  prevDailyBar?: SnapshotBar | null;
};

/** Alpaca's /v2/clock. */
export type MarketClock = { timestamp: string; is_open: boolean; next_open: string; next_close: string };

export type LiveQuote = {
  /** The ticker as Plaid gives it (Stash's symbol). */
  symbol: string;
  price: number | null;
  /** When that price traded; null for a session's close. */
  priceAsOf: string | null;
  /** iex = real time (one exchange); delayed = all exchanges, 15 minutes late; close = a session's close. */
  source: "iex" | "delayed" | "close";
  /** The New York trading day `price` belongs to. */
  sessionDate: string | null;
  /** The close of the session before `sessionDate`: what "today" is measured from. */
  prevClose: number | null;
  prevSessionDate: string | null;
};

export type MarketPhase = "open" | "pre" | "closed";

/** Over this old, an IEX trade yields to a newer consolidated one. */
export const STALE_IEX_MS = 5 * 60_000;

const NY = "America/New_York";

/** An instant → its New York calendar date, YYYY-MM-DD. */
export function nyDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: NY, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(iso),
  );
}

/** An instant → minutes after midnight, New York time. */
export function nyMinutes(iso: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: NY, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(iso));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** US equities open at 9:30 ET on every trading day (early closes exist; early opens don't). */
const REGULAR_OPEN_MINUTES = 9 * 60 + 30;

export function marketPhase(clock: MarketClock): MarketPhase {
  if (clock.is_open) return "open";
  // Closed, but the next open is today: before the bell on a trading day.
  return nyDate(clock.next_open) === nyDate(clock.timestamp) ? "pre" : "closed";
}

/**
 * Plaid's ticker → the provider's. Share classes: Plaid may write BRK-B or
 * BRK/B, Alpaca wants BRK.B. A ticker that can't be a listed stock (CUR:USD)
 * gives null.
 */
export function toProviderSymbol(ticker: string | null): string | null {
  const t = (ticker ?? "").trim().toUpperCase();
  if (!t || t.includes(":") || t.length > 12) return null;
  const mapped = t.replace(/[-/]/g, ".");
  return /^[A-Z][A-Z0-9.]*$/.test(mapped) ? mapped : null;
}

/**
 * Which held securities are priced live: listed stocks and ETFs. Mutual funds
 * have one price a day (NAV, after the close) — no live price exists — and
 * cash is $1.00; both keep their brokerage price.
 */
export function quotesLive(security: { type: string | null; isCash: boolean; ticker: string | null }): boolean {
  if (security.isCash) return false;
  const type = (security.type ?? "").toLowerCase();
  return (type === "equity" || type === "etf") && toProviderSymbol(security.ticker) !== null;
}

type DatedBar = { date: string; close: number; sip: boolean };

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function datedBars(iex: Snapshot | undefined, delayed: Snapshot | undefined): DatedBar[] {
  const out: DatedBar[] = [];
  const add = (bar: SnapshotBar | null | undefined, sip: boolean) => {
    const close = finite(bar?.c);
    if (!bar?.t || close === null || Number.isNaN(Date.parse(bar.t))) return;
    out.push({ date: nyDate(bar.t), close, sip });
  };
  add(delayed?.dailyBar, true);
  add(delayed?.prevDailyBar, true);
  add(iex?.dailyBar, false);
  add(iex?.prevDailyBar, false);
  return out;
}

/** The latest bar dated on or before / strictly before `date`; every exchange (SIP) wins a tie. */
function latestBar(bars: DatedBar[], date: string, strict: boolean): DatedBar | null {
  let best: DatedBar | null = null;
  for (const b of bars) {
    if (strict ? b.date >= date : b.date > date) continue;
    if (!best || b.date > best.date || (b.date === best.date && b.sip && !best.sip)) best = b;
  }
  return best;
}

function tradeOf(t: SnapshotTrade | null | undefined): { price: number; at: string } | null {
  const price = finite(t?.p);
  if (price === null || !t?.t || Number.isNaN(Date.parse(t.t))) return null;
  return { price, at: t.t };
}

/**
 * One symbol's quote from its two snapshots (IEX real time, and the delayed
 * consolidated feed — either may be missing) at the moment `clock` was read.
 */
export function quoteFromSnapshots(
  symbol: string,
  iex: Snapshot | undefined,
  delayed: Snapshot | undefined,
  clock: MarketClock,
): LiveQuote {
  const today = nyDate(clock.timestamp);
  const phase = marketPhase(clock);
  const bars = datedBars(iex, delayed);
  const none: LiveQuote = {
    symbol,
    price: null,
    priceAsOf: null,
    source: "close",
    sessionDate: null,
    prevClose: null,
    prevSessionDate: null,
  };

  if (phase === "open") {
    const prev = latestBar(bars, today, true);
    // A trade counts once the regular session has started today.
    const regular = <T extends { at: string }>(t: T | null): T | null =>
      t !== null && nyDate(t.at) === today && nyMinutes(t.at) >= REGULAR_OPEN_MINUTES ? t : null;
    const fromIex = regular(tradeOf(iex?.latestTrade));
    const fromDelayed = regular(tradeOf(delayed?.latestTrade));
    const now = Date.parse(clock.timestamp);
    let pick: { price: number; at: string; source: "iex" | "delayed" } | null = null;
    if (fromIex && now - Date.parse(fromIex.at) <= STALE_IEX_MS) pick = { ...fromIex, source: "iex" };
    else if (fromIex && fromDelayed) {
      pick = Date.parse(fromDelayed.at) > Date.parse(fromIex.at) ? { ...fromDelayed, source: "delayed" } : { ...fromIex, source: "iex" };
    } else if (fromIex) pick = { ...fromIex, source: "iex" };
    else if (fromDelayed) pick = { ...fromDelayed, source: "delayed" };

    if (!pick) {
      // Open, but no regular trade yet: unchanged from the previous close.
      return prev
        ? { ...none, price: prev.close, sessionDate: today, prevClose: prev.close, prevSessionDate: prev.date }
        : none;
    }
    return {
      symbol,
      price: pick.price,
      priceAsOf: pick.at,
      source: pick.source,
      sessionDate: today,
      prevClose: prev?.close ?? null,
      prevSessionDate: prev?.date ?? null,
    };
  }

  // Closed. Before the bell, a bar dated today is pre-market trading: skip it.
  const session = latestBar(bars, today, phase === "pre");
  if (!session) return none;
  const prev = latestBar(bars, session.date, true);
  return {
    ...none,
    price: session.close,
    sessionDate: session.date,
    prevClose: prev?.close ?? null,
    prevSessionDate: prev?.date ?? null,
  };
}

/**
 * Every symbol's quote. `iex`/`delayed` are keyed by the PROVIDER's symbol;
 * the result is keyed by Stash's (Plaid's) ticker. A symbol the provider
 * didn't return is left out — its holding keeps the brokerage's price.
 */
export function quotesFromSnapshots(
  tickers: string[],
  iex: Record<string, Snapshot>,
  delayed: Record<string, Snapshot> | null,
  clock: MarketClock,
): Record<string, LiveQuote> {
  const out: Record<string, LiveQuote> = {};
  for (const ticker of tickers) {
    const symbol = toProviderSymbol(ticker);
    if (!symbol) continue;
    const q = quoteFromSnapshots(ticker, iex[symbol], delayed?.[symbol], clock);
    if (q.price !== null) out[ticker] = q;
  }
  return out;
}

/**
 * Before the bell, a daily bar pre-market trading has started for today
 * pushes the session before the last one out of the snapshot, so a fresh
 * quote can't say how the last session moved. The previous fetch knew (same
 * session, its previous close): keep that rather than lose it.
 */
export function carryForward(
  next: Record<string, LiveQuote>,
  previous: Record<string, LiveQuote> | null | undefined,
): Record<string, LiveQuote> {
  if (!previous) return next;
  const out: Record<string, LiveQuote> = { ...next };
  for (const [ticker, q] of Object.entries(next)) {
    const old = previous[ticker];
    if (q.prevClose === null && old && old.sessionDate === q.sessionDate && old.prevClose !== null) {
      out[ticker] = { ...q, prevClose: old.prevClose, prevSessionDate: old.prevSessionDate };
    }
  }
  return out;
}

// ---- when to ask again (the shared cache's rules) -------------------------------

/** While open, a quote is fresh for this long. */
export const OPEN_TTL_MS = 60_000;
/** While closed, at most this often (only someone looking ever triggers it). */
export const CLOSED_TTL_MS = 6 * 3_600_000;

export type CacheState = {
  fetchedAt: string | null;
  /** Was the market open when the quotes were fetched? */
  fetchedOpen: boolean;
  clock: MarketClock | null;
  symbols: string[];
  backoffUntil: string | null;
};

/** Is the stored clock still telling the truth (no open or close since)? */
export function clockValid(clock: MarketClock | null, now: number): boolean {
  if (!clock) return false;
  const boundary = Date.parse(clock.is_open ? clock.next_close : clock.next_open);
  return Number.isFinite(boundary) && now < boundary;
}

/**
 * Should a request refresh the shared quotes now? Never inside a back-off.
 * Otherwise: a symbol missing, the clock out of date (the market opened or
 * closed since), over a minute old while open — and, while closed, once
 * after quotes fetched during a session (to catch the close), then at most
 * every CLOSED_TTL_MS.
 */
export function needsRefresh(state: CacheState | null, wanted: string[], now: number): boolean {
  // A back-off wins even over an empty cache: a failing first fetch must not
  // be retried by every request.
  if (state?.backoffUntil && now < Date.parse(state.backoffUntil)) return false;
  if (!state || !state.fetchedAt) return true;
  const have = new Set(state.symbols);
  if (wanted.some((s) => !have.has(s))) return true;
  if (!clockValid(state.clock, now)) return true;
  const age = now - Date.parse(state.fetchedAt);
  if (state.clock?.is_open) return age > OPEN_TTL_MS;
  return state.fetchedOpen || age > CLOSED_TTL_MS;
}

/** After the Nth failure in a row: 30 s, 1, 2, 4 … capped at 10 minutes, with ±20% jitter. */
export function backoffMs(failures: number, random = Math.random()): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, failures - 1), 600_000);
  return Math.round(base * (0.8 + 0.4 * random));
}
