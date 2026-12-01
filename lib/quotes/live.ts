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
 *
 * PRE-MARKET (4:00–9:30 ET) and AFTER-HOURS (4:00–8:00 PM ET) trading is
 * shown APART, as `extended`, the way brokerages show it: never in the price,
 * the value or "today", which stay at the official close (so they still match
 * Fidelity's "Today's gain"). It comes from the consolidated feed's latest
 * one-minute bar, 15 minutes delayed: IEX, the free real-time feed, barely
 * trades outside regular hours (checked: 3 of 15 held stocks and ETFs had any
 * pre-market trade on IEX, every one of them on the consolidated feed). That
 * bar leaves out the exchanges' official-close reports printed at 8 PM, which
 * the snapshot's latest trade doesn't.
 */

export type SnapshotTrade = { p?: number | null; t?: string | null };
export type SnapshotBar = { t?: string | null; o?: number; h?: number; l?: number; c?: number | null; v?: number };
export type Snapshot = {
  latestTrade?: SnapshotTrade | null;
  /** The latest one-minute bar: its close is the latest trade that counts as a price. */
  minuteBar?: SnapshotBar | null;
  dailyBar?: SnapshotBar | null;
  prevDailyBar?: SnapshotBar | null;
};

/** Trading outside regular hours since the last session's close. */
export type ExtendedTrade = {
  /** pre = before today's open; post = after `sessionDate`'s close. */
  session: "pre" | "post";
  price: number;
  /** The minute it traded (every exchange, 15 minutes delayed). */
  asOf: string;
};

/**
 * Alpaca's /v2/clock, plus the recent trading days' hours from its calendar
 * (`sessions`, keyed by New York date) when that answered: on an early-close
 * day the close is 1:00 PM and after-hours ends at 5:00 PM.
 */
export type MarketClock = {
  timestamp: string;
  is_open: boolean;
  next_open: string;
  next_close: string;
  sessions?: Record<string, SessionHours>;
};

/** A trading day's regular close and the end of its after-hours trading, in minutes after midnight ET. */
export type SessionHours = { closeMinutes: number; endMinutes: number };

/** Alpaca's /v2/calendar days → hours by date ("13:00" and "1700" style times). */
export function sessionsFromCalendar(
  days: Array<{ date?: unknown; open?: unknown; close?: unknown; session_open?: unknown; session_close?: unknown }>,
): Record<string, SessionHours> {
  const minutes = (v: unknown): number | null => {
    const m = /^(\d{1,2}):?(\d{2})$/.exec(String(v ?? "").trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const out: Record<string, SessionHours> = {};
  for (const d of days) {
    const close = minutes(d.close);
    const end = minutes(d.session_close);
    if (typeof d.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && close !== null && end !== null && end > close) {
      out[d.date] = { closeMinutes: close, endMinutes: end };
    }
  }
  return out;
}

/** A YYYY-MM-DD date `days` later (negative: earlier), as a calendar day. */
export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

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
  /**
   * While the market is closed: the latest pre-market or after-hours trade,
   * measured against `price` (the session's close). Never part of `price`.
   * Absent from quotes cached before it existed.
   */
  extended?: ExtendedTrade | null;
  /**
   * The 52-week range: a year of split-adjusted daily highs and lows (asked
   * for once a day), widened by the latest session's own.
   */
  range52?: { low: number; high: number } | null;
  /** The New York day that year of bars was last asked for. */
  range52Checked?: string | null;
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
/** Pre-market trading starts at 4:00 ET. */
const PRE_MARKET_MINUTES = 4 * 60;
/**
 * A normal day's hours: the regular close (4:00 PM) and the end of
 * after-hours trading (8:00 PM). The calendar's own hours replace them when
 * known (an early close: 1:00 PM and 5:00 PM). Without the calendar, an early
 * close's after-hours trades before 4:01 PM are left out: missing, never wrong.
 */
const NORMAL_HOURS: SessionHours = { closeMinutes: 16 * 60, endMinutes: 20 * 60 };
/** The consolidated feed's delay: its last after-hours trades arrive by 8:15. */
const DELAYED_FEED_MINUTES = 15;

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
 * The consolidated feed's latest minute bar as pre-market or after-hours
 * trading since the close of `sessionDate`, or null when it isn't: still the
 * regular session, the closing auction's minute (the close's own minute, so
 * after-hours counts from a minute later), or older than that close (no trade
 * since). `today` is New York's date now; `hours` that session's.
 */
export function extendedTrade(
  bar: SnapshotBar | null | undefined,
  sessionDate: string,
  today: string,
  hours: SessionHours = NORMAL_HOURS,
): ExtendedTrade | null {
  const price = finite(bar?.c);
  if (price === null || !bar?.t || Number.isNaN(Date.parse(bar.t))) return null;
  const date = nyDate(bar.t);
  const minute = nyMinutes(bar.t);
  if (date === sessionDate && minute > hours.closeMinutes && minute < hours.endMinutes) {
    return { session: "post", price, asOf: bar.t };
  }
  if (date === today && date > sessionDate && minute >= PRE_MARKET_MINUTES && minute < REGULAR_OPEN_MINUTES) {
    return { session: "pre", price, asOf: bar.t };
  }
  return null;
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
    // Measured against that close; only the consolidated feed has the trading.
    extended: extendedTrade(delayed?.minuteBar, session.date, today, clock.sessions?.[session.date]),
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

// ---- the 52-week range ------------------------------------------------------------

/** How far back the 52-week range reaches. */
export const RANGE_DAYS = 365;

/** The lowest low and highest high among daily bars; null without any. */
export function rangeOfBars(bars: Array<SnapshotBar | null | undefined>): { low: number; high: number } | null {
  let low = Infinity;
  let high = -Infinity;
  for (const b of bars) {
    const l = finite(b?.l);
    const h = finite(b?.h);
    if (l !== null && l > 0) low = Math.min(low, l);
    if (h !== null && h > 0) high = Math.max(high, h);
  }
  return Number.isFinite(low) && Number.isFinite(high) && high >= low ? { low, high } : null;
}

/** Stash tickers whose year of bars hasn't been asked for yet today (New York). */
export function rangesDue(tickers: string[], previous: Record<string, LiveQuote> | null | undefined, today: string): string[] {
  return tickers.filter((t) => toProviderSymbol(t) !== null && previous?.[t]?.range52Checked !== today);
}

/**
 * Each quote's 52-week range: from the year of daily bars asked for today
 * (`fetched`, keyed by the PROVIDER's symbol; null when that call failed),
 * else the range the last fetch kept — widened by the latest session's own
 * high and low, so a new high shows at once. `asked`: the tickers asked for
 * today, success or not, so a failure isn't retried every minute; the kept
 * range (yesterday's) stands in. Never a range from today's bar alone.
 */
export function withYearRanges(
  quotes: Record<string, LiveQuote>,
  previous: Record<string, LiveQuote> | null | undefined,
  fetched: Record<string, SnapshotBar[]> | null,
  asked: string[],
  today: string,
  iex: Record<string, Snapshot>,
  delayed: Record<string, Snapshot> | null,
): Record<string, LiveQuote> {
  const askedNow = new Set(asked);
  const out: Record<string, LiveQuote> = {};
  for (const [ticker, q] of Object.entries(quotes)) {
    const symbol = toProviderSymbol(ticker);
    const kept = previous?.[ticker];
    const year = symbol && fetched?.[symbol] ? rangeOfBars(fetched[symbol]) : null;
    const base = year ?? kept?.range52 ?? null;
    const latest = symbol ? (delayed?.[symbol]?.dailyBar ?? iex[symbol]?.dailyBar) : null;
    out[ticker] = {
      ...q,
      range52: base ? rangeOfBars([{ l: base.low, h: base.high }, latest]) : null,
      range52Checked: askedNow.has(ticker) ? today : (kept?.range52Checked ?? null),
    };
  }
  return out;
}

// ---- when to ask again (the shared cache's rules) -------------------------------

/** While open, a quote is fresh for this long. */
export const OPEN_TTL_MS = 60_000;
/** During pre-market and after-hours trading, likewise. */
export const EXTENDED_TTL_MS = 60_000;
/** While closed, at most this often (only someone looking ever triggers it). */
export const CLOSED_TTL_MS = 6 * 3_600_000;

export type CacheState = {
  fetchedAt: string | null;
  /** Was the market open when the quotes were fetched? */
  fetchedOpen: boolean;
  clock: MarketClock | null;
  symbols: string[];
  backoffUntil: string | null;
  /** The latest trading day among the cached quotes. */
  sessionDate?: string | null;
};

/**
 * Is pre-market or after-hours trading going on now — worth asking again
 * every minute while someone looks? Pre-market: 4:00 ET until the open on a
 * trading day. After hours: from today's close until the consolidated feed's
 * last trades have arrived (8:15, or 5:15 after an early close).
 * `open`/`nextOpen`/`sessions` are the market clock's, `lastSessionDate` the
 * latest trading day among the quotes.
 */
export function extendedWindow(
  open: boolean,
  nextOpen: string | null,
  now: number,
  lastSessionDate: string | null | undefined,
  sessions?: Record<string, SessionHours>,
): "pre" | "post" | null {
  if (open) return null;
  const iso = new Date(now).toISOString();
  const today = nyDate(iso);
  const minute = nyMinutes(iso);
  if (nextOpen && nyDate(nextOpen) === today && minute >= PRE_MARKET_MINUTES && minute < REGULAR_OPEN_MINUTES) return "pre";
  const hours = (lastSessionDate && sessions?.[lastSessionDate]) || NORMAL_HOURS;
  if (lastSessionDate === today && minute < hours.endMinutes + DELAYED_FEED_MINUTES) return "post";
  return null;
}

/** Is the stored clock still telling the truth (no open or close since)? */
export function clockValid(clock: MarketClock | null, now: number): boolean {
  if (!clock) return false;
  const boundary = Date.parse(clock.is_open ? clock.next_close : clock.next_open);
  return Number.isFinite(boundary) && now < boundary;
}

/**
 * Should a request refresh the shared quotes now? Never inside a back-off.
 * Otherwise: a symbol missing, the clock out of date (the market opened or
 * closed since), over a minute old while open or during pre-market and
 * after-hours trading — and, while closed, once after quotes fetched during
 * a session (to catch the close), then at most every CLOSED_TTL_MS.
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
  if (state.fetchedOpen) return true;
  if (extendedWindow(false, state.clock?.next_open ?? null, now, state.sessionDate, state.clock?.sessions)) {
    return age > EXTENDED_TTL_MS;
  }
  return age > CLOSED_TTL_MS;
}

/** After the Nth failure in a row: 30 s, 1, 2, 4 … capped at 10 minutes, with ±20% jitter. */
export function backoffMs(failures: number, random = Math.random()): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, failures - 1), 600_000);
  return Math.round(base * (0.8 + 0.4 * random));
}
