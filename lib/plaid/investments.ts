/**
 * Investment holdings from the bank feed — PURE, so every figure Net Worth
 * shows is unit-tested (lib/plaid/investments.test.ts). The database and
 * Plaid side is lib/plaid/holdings.ts. Safe to import from the browser.
 *
 * Plaid's /investments/holdings/get returns, per account, what is held
 * (quantity, the brokerage's price and value, cost basis) and what each
 * security is. Plaid refreshes it at least once each market day, mostly
 * overnight after prices settle — never live.
 *
 * THE DAY'S CHANGE is measured, per holding, as quantity × (price − the
 * security's previous stored price). Stash keeps one price per security per
 * price date (`plaid_security_prices`), so "previous" is the latest price
 * dated before the current one: yesterday's close on a normal day, Friday's
 * on a Monday. It is market movement only — money paid in or taken out
 * changes the value but is not a gain. Plaid's own dated close for each
 * security is kept as an EARLIER price too (never over the brokerage's own
 * price for that date), so the change is known from the first fetch. With no
 * earlier price at all it is unknown (null), never a guess.
 *
 * A brokerage may leave uninvested cash out of its holdings (Fidelity's core
 * position, SPAXX): the account's balance then exceeds what its holdings add
 * up to. That difference and any cash it does list are ONE "Cash" line, last
 * in the account; everything else is largest first.
 */

import type { LiveQuote } from "@/lib/quotes/live";

// ---- Plaid's response (the fields Stash reads) -----------------------------

export type PlaidHolding = {
  account_id: string;
  security_id: string;
  quantity: number | null;
  institution_price: number | null;
  institution_price_as_of?: string | null;
  institution_price_datetime?: string | null;
  institution_value: number | null;
  cost_basis: number | null;
  iso_currency_code: string | null;
  unofficial_currency_code?: string | null;
};

export type PlaidSecurity = {
  security_id: string;
  name: string | null;
  ticker_symbol: string | null;
  /** cash, cryptocurrency, derivative, equity, etf, fixed income, loan, mutual fund, other */
  type: string | null;
  is_cash_equivalent?: boolean | null;
  close_price?: number | null;
  close_price_as_of?: string | null;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
};

/** Same shape as /accounts/get's, so lib/plaid/balances.ts stores these balances too. */
export type PlaidHoldingsAccount = {
  account_id: string;
  type?: string | null;
  balances: {
    current: number | null;
    available: number | null;
    limit: number | null;
    iso_currency_code: string | null;
    last_updated_datetime?: string | null;
  };
};

export type PlaidHoldingsResponse = {
  accounts: PlaidHoldingsAccount[];
  holdings: PlaidHolding[];
  securities: PlaidSecurity[];
};

// ---- what Stash stores ------------------------------------------------------

export type HoldingRow = {
  accountId: string;
  securityId: string;
  quantity: number;
  price: number | null;
  priceDate: string | null;
  value: number | null;
  costBasis: number | null;
  currency: string | null;
};

export type SecurityRow = {
  securityId: string;
  ticker: string | null;
  name: string | null;
  type: string | null;
  isCash: boolean;
  closePrice: number | null;
  closePriceAsOf: string | null;
  currency: string | null;
};

export type PriceRow = { securityId: string; priceDate: string; price: number };

export type ValueRow = { accountId: string; valueDate: string; value: number; costBasis: number | null };

const DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

/** A Plaid date or datetime → its YYYY-MM-DD, or null. */
function dayOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = DATE_RE.exec(v);
  return m && !Number.isNaN(Date.parse(m[1])) ? m[1] : null;
}

function finite(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

function trimmed(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Fidelity's core money markets: cash in all but name, whatever type Plaid gives them. */
const MONEY_MARKET_TICKERS = new Set(["SPAXX", "FDRXX", "FZFXX", "SPRXX", "FCASH", "FZDXX"]);

/**
 * Plaid writes cash as a security of type "cash" (ticker CUR:USD) or flags a
 * money market fund; a money market it doesn't flag counts too. All of it is
 * one "Cash" line on Net Worth.
 */
function isCashSecurity(
  s: Pick<PlaidSecurity, "type" | "is_cash_equivalent" | "ticker_symbol" | "name"> | undefined,
): boolean {
  if (!s) return false;
  const ticker = (s.ticker_symbol ?? "").trim().toUpperCase();
  return (
    s.is_cash_equivalent === true ||
    s.type === "cash" ||
    ticker.startsWith("CUR:") ||
    MONEY_MARKET_TICKERS.has(ticker) ||
    /money market/i.test(s.name ?? "")
  );
}

/**
 * Plaid's response → the rows Stash stores. `today` (the scope's local date)
 * dates a price Plaid didn't date, and each account's value. Holdings for an
 * account Stash doesn't know (`accountIds`) are left out; two lines for the
 * same security in one account are merged.
 */
export function readHoldings(
  res: PlaidHoldingsResponse,
  opts: { today: string; accountIds?: Set<string> },
): { holdings: HoldingRow[]; securities: SecurityRow[]; prices: PriceRow[]; closes: PriceRow[]; values: ValueRow[] } {
  const securityById = new Map<string, PlaidSecurity>();
  for (const s of res.securities ?? []) if (s?.security_id) securityById.set(s.security_id, s);

  const merged = new Map<string, HoldingRow>();
  for (const h of res.holdings ?? []) {
    if (!h?.account_id || !h.security_id) continue;
    if (opts.accountIds && !opts.accountIds.has(h.account_id)) continue;
    const quantity = finite(h.quantity);
    if (quantity === null) continue;
    const price = finite(h.institution_price);
    const value = finite(h.institution_value) ?? (price !== null ? cents(quantity * price) : null);
    // The market day the price belongs to. A price that IS Plaid's dated
    // close for the security is that day's close: Plaid's own "as of" is when
    // it last pulled from the brokerage (Monday's pull of Fidelity carries
    // Friday's close, stamped Monday). Else that "as of", else the fetch day.
    const security = securityById.get(h.security_id);
    const closeDate = price !== null && finite(security?.close_price) === price ? dayOf(security?.close_price_as_of) : null;
    const row: HoldingRow = {
      accountId: h.account_id,
      securityId: h.security_id,
      quantity,
      price,
      priceDate:
        price === null
          ? null
          : (closeDate ?? dayOf(h.institution_price_as_of) ?? dayOf(h.institution_price_datetime) ?? opts.today),
      value: value === null ? null : cents(value),
      costBasis: finite(h.cost_basis) === null ? null : cents(finite(h.cost_basis) as number),
      currency: trimmed(h.iso_currency_code) ?? trimmed(h.unofficial_currency_code),
    };
    const key = `${row.accountId}\u0000${row.securityId}`;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, row);
      continue;
    }
    const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : cents(a + b));
    merged.set(key, {
      ...prev,
      quantity: prev.quantity + row.quantity,
      value: sum(prev.value, row.value),
      costBasis: sum(prev.costBasis, row.costBasis),
    });
  }
  const holdings = [...merged.values()];

  const securities: SecurityRow[] = [...securityById.values()].map((s) => ({
    securityId: s.security_id,
    ticker: trimmed(s.ticker_symbol),
    name: trimmed(s.name),
    type: trimmed(s.type),
    isCash: isCashSecurity(s),
    closePrice: finite(s.close_price),
    closePriceAsOf: dayOf(s.close_price_as_of),
    currency: trimmed(s.iso_currency_code) ?? trimmed(s.unofficial_currency_code),
  }));

  // One price per security: the latest-dated one any account reports.
  const priceBySecurity = new Map<string, PriceRow>();
  for (const h of holdings) {
    if (h.price === null || h.priceDate === null) continue;
    const prev = priceBySecurity.get(h.securityId);
    if (!prev || h.priceDate > prev.priceDate) {
      priceBySecurity.set(h.securityId, { securityId: h.securityId, priceDate: h.priceDate, price: h.price });
    }
  }

  // Plaid's own close for a security, when dated before the brokerage's
  // price: a real earlier price, stored only where Stash has none of its own.
  const closes: PriceRow[] = [];
  for (const s of securities) {
    const current = priceBySecurity.get(s.securityId);
    if (!current || s.closePrice === null || s.closePriceAsOf === null) continue;
    if (s.closePriceAsOf < current.priceDate) {
      closes.push({ securityId: s.securityId, priceDate: s.closePriceAsOf, price: s.closePrice });
    }
  }

  // Each investment account's value today: the balance (which includes cash
  // a brokerage may not list as a holding), else its holdings.
  const values: ValueRow[] = [];
  for (const a of res.accounts ?? []) {
    if (!a?.account_id || (a.type && a.type !== "investment")) continue;
    if (opts.accountIds && !opts.accountIds.has(a.account_id)) continue;
    const own = holdings.filter((h) => h.accountId === a.account_id);
    let value: number | null = null;
    let costBasis: number | null = null;
    const balance = finite(a.balances?.current);
    if (own.length > 0 && own.every((h) => h.value !== null)) {
      const held = cents(own.reduce((s, h) => s + (h.value as number), 0));
      value = balance !== null ? cents(balance) : held;
      // What the holdings don't cover is cash: its cost is its value.
      let basis = value > held ? value - held : 0;
      for (const h of own) {
        const cash = isCashSecurity(securityById.get(h.securityId));
        const b = h.costBasis ?? (cash ? h.value : null);
        if (b === null) {
          basis = NaN;
          break;
        }
        basis += b;
      }
      costBasis = Number.isFinite(basis) ? cents(basis) : null;
    } else {
      value = balance === null ? null : cents(balance);
    }
    if (value !== null) values.push({ accountId: a.account_id, valueDate: opts.today, value, costBasis });
  }

  return { holdings, securities, prices: [...priceBySecurity.values()], closes, values };
}

// ---- what Net Worth shows ----------------------------------------------------

export type StoredHolding = {
  accountId: string;
  securityId: string;
  quantity: number;
  price: number | null;
  priceDate: string | null;
  value: number | null;
  costBasis: number | null;
};

export type StoredSecurity = {
  securityId: string;
  ticker: string | null;
  name: string | null;
  type: string | null;
  isCash: boolean;
};

export type StoredPrice = { securityId: string; priceDate: string; price: number };

export type StoredInvestmentAccount = {
  accountId: string;
  itemId: string;
  institution: string | null;
  name: string;
  mask: string | null;
  subtype: string | null;
  /** The bank's own figure for the account (plaid_accounts.balance_current). */
  balance: number | null;
  balanceAsOf: string | null;
  /** The Stash account this one feeds, if any: then it's already in Account Balances. */
  linkedAccountId: string | null;
};

export type HoldingView = {
  securityId: string;
  ticker: string | null;
  name: string;
  type: string | null;
  isCash: boolean;
  quantity: number;
  price: number | null;
  priceDate: string | null;
  /** Per share, since the previous close (Fidelity's "Last price change"); null while unknown. */
  priceChange: number | null;
  value: number | null;
  /** This holding's share of its account's value, in percent (Fidelity's "Percent of account"). */
  percentOfAccount: number | null;
  costBasis: number | null;
  /** Cost basis per share (Fidelity's "Average cost basis"). */
  averageCost: number | null;
  /** The 52-week low and high (stocks and ETFs, from the live-price provider). */
  range52?: { low: number; high: number } | null;
  gain: number | null;
  gainPct: number | null;
  /** Market movement since the previous stored price; null while unknown. */
  dayChange: number | null;
  dayChangePct: number | null;
  /** The date of the price `dayChange` is measured from. */
  changeSince: string | null;
  /**
   * Where `price` came from: the brokerage via Plaid (daily), or a live quote
   * (lib/quotes/live.ts): iex real time, delayed 15 minutes, or a session close.
   */
  priceSource: "brokerage" | LiveQuote["source"];
  /** When a live price traded (null for a close or the brokerage's price). */
  priceAsOf: string | null;
  /** Live session, but this holding's price for it isn't out yet (a mutual fund before its NAV): today is $0. */
  pendingToday?: boolean;
  /**
   * Market closed: the latest pre-market or after-hours trade (every
   * exchange, 15 minutes delayed) against the close `price` is. Shown apart,
   * as brokerages do — never in `value` or `dayChange`.
   */
  extended?: ExtendedView | null;
};

export type ExtendedView = {
  session: "pre" | "post";
  price: number;
  asOf: string;
  change: number;
  changePct: number | null;
};

/** An account's (or every account's) pre-market or after-hours move since the close. */
export type ExtendedMove = {
  /** pre when any holding has traded before today's open, else post. */
  session: "pre" | "post";
  /** The latest such trade. */
  asOf: string;
  /** Holdings with no trade since the close count as unchanged. */
  change: number;
  changePct: number | null;
};

export type AccountView = Omit<StoredInvestmentAccount, "balance" | "balanceAsOf"> & {
  value: number | null;
  valueAsOf: string | null;
  costBasis: number | null;
  gain: number | null;
  gainPct: number | null;
  /** False when some holding has no cost basis: `gain` covers only the others. */
  gainComplete: boolean;
  dayChange: number | null;
  dayChangePct: number | null;
  changeSince: string | null;
  /** The latest price date among its holdings ("prices as of"). */
  priceDate: string | null;
  /** Some holding is priced from a live quote, so `value` has moved off the brokerage's balance. */
  live: boolean;
  /** The value before live quotes moved it: the brokerage's balance (or listed holdings). */
  baseValue: number | null;
  /** Pre-market or after-hours, apart from `value`; null when none of its holdings has traded since the close. */
  extended: ExtendedMove | null;
  holdings: HoldingView[];
};

export type InvestmentsSummary = {
  accounts: AccountView[];
  totals: {
    value: number;
    dayChange: number | null;
    dayChangePct: number | null;
    extended: ExtendedMove | null;
    gain: number | null;
    gainPct: number | null;
    /** Accounts no Stash account counts yet — what Net Worth adds on its own. */
    unlinkedValue: number;
    priceDate: string | null;
    changeSince: string | null;
  };
};

/** The id of each account's one "Cash" line (never a real Plaid security id). */
export const CASH_LINE_ID = "__cash__";

/** `tickers`: the money markets the brokerage did list, if any (SPAXX, …). */
function cashLine(value: number, tickers: string[]): HoldingView {
  return {
    securityId: CASH_LINE_ID,
    ticker: tickers.length > 0 ? tickers.join(", ") : null,
    name: "Cash",
    type: "cash",
    isCash: true,
    quantity: value,
    price: 1,
    priceDate: null,
    priceChange: null,
    value,
    percentOfAccount: null,
    costBasis: value,
    averageCost: null,
    gain: 0,
    gainPct: 0,
    dayChange: 0,
    dayChangePct: 0,
    changeSince: null,
    priceSource: "brokerage",
    priceAsOf: null,
  };
}

/** The latest stored price for a security dated strictly before `before`. */
export function previousPrice(prices: StoredPrice[], securityId: string, before: string): StoredPrice | null {
  let best: StoredPrice | null = null;
  for (const p of prices) {
    if (p.securityId !== securityId || p.priceDate >= before) continue;
    if (!best || p.priceDate > best.priceDate) best = p;
  }
  return best;
}

function pct(change: number, base: number): number | null {
  return base > 0 ? Math.round((change / base) * 10000) / 100 : null;
}

/** A per-share figure, to the hundredth of a cent. */
function perShare(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function averageCostOf(costBasis: number | null, quantity: number, isCash: boolean): number | null {
  return !isCash && costBasis !== null && quantity > 0 ? perShare(costBasis / quantity) : null;
}

function maxDate(dates: Array<string | null>): string | null {
  let best: string | null = null;
  for (const d of dates) if (d && (!best || d > best)) best = d;
  return best;
}

/** Several pre-market/after-hours moves as one, as a share of `base` (the value at the close). */
function combineExtended(
  moves: Array<{ session: "pre" | "post"; asOf: string; change: number }>,
  base: number | null,
): ExtendedMove | null {
  if (moves.length === 0) return null;
  const change = cents(moves.reduce((s, m) => s + m.change, 0));
  return {
    session: moves.some((m) => m.session === "pre") ? "pre" : "post",
    asOf: maxDate(moves.map((m) => m.asOf)) as string,
    change,
    changePct: base !== null ? pct(change, base) : null,
  };
}

/**
 * "Today" as Net Worth shows it: the day's move with pre-market or after-hours
 * trading folded in. `value` and `dayChange` themselves stay at the official
 * close (they keep matching the brokerage); only this display figure moves.
 *
 * - After hours (the same session): the session's move plus the trading since
 *   its close — ext price against the previous close.
 * - Pre-market (`preMarket`: something has traded before today's open): the
 *   last session's move is yesterday's, so today is only the trading since
 *   that close. A row with none is unchanged.
 */
export function todayWithExtended(
  row: {
    value: number | null;
    dayChange: number | null;
    dayChangePct: number | null;
    extended?: { change: number } | null;
  },
  preMarket: boolean,
): { change: number | null; pct: number | null } {
  if (preMarket) {
    const change = cents(row.extended?.change ?? 0);
    return { change, pct: row.value !== null ? pct(change, row.value) : null };
  }
  if (!row.extended) return { change: row.dayChange, pct: row.dayChangePct };
  if (row.dayChange === null) return { change: null, pct: null };
  const change = cents(row.dayChange + row.extended.change);
  return { change, pct: row.value !== null ? pct(change, row.value - row.dayChange) : null };
}

export function holdingView(
  h: StoredHolding,
  security: StoredSecurity | undefined,
  prices: StoredPrice[],
  live?: LiveQuote,
): HoldingView {
  const isCash = security?.isCash === true;
  // A live quote replaces the brokerage's price, and "today" is then measured
  // from the previous session's close the quote carries.
  if (!isCash && live && live.price !== null) {
    const value = cents(h.quantity * live.price);
    const costBasis = h.costBasis;
    const gain = costBasis !== null ? cents(value - costBasis) : null;
    const dayChange = live.prevClose !== null ? cents(h.quantity * (live.price - live.prevClose)) : null;
    // Only against a session's close: while the market is open, today is the price.
    const ext = live.source === "close" ? (live.extended ?? null) : null;
    return {
      securityId: h.securityId,
      ticker: security?.ticker ?? null,
      name: security?.name ?? security?.ticker ?? "Unknown security",
      type: security?.type ?? null,
      isCash,
      quantity: h.quantity,
      price: live.price,
      priceDate: live.sessionDate,
      priceChange: live.prevClose !== null ? perShare(live.price - live.prevClose) : null,
      value,
      percentOfAccount: null,
      costBasis,
      averageCost: averageCostOf(costBasis, h.quantity, isCash),
      range52: live.range52 ?? null,
      gain,
      gainPct: gain !== null && costBasis !== null ? pct(gain, costBasis) : null,
      dayChange,
      dayChangePct: live.prevClose !== null ? pct(live.price - live.prevClose, live.prevClose) : null,
      changeSince: dayChange !== null ? live.prevSessionDate : null,
      priceSource: live.source,
      priceAsOf: live.priceAsOf,
      extended: ext
        ? {
            session: ext.session,
            price: ext.price,
            asOf: ext.asOf,
            change: cents(h.quantity * (ext.price - live.price)),
            changePct: pct(ext.price - live.price, live.price),
          }
        : null,
    };
  }
  let dayChange: number | null = null;
  let dayChangePct: number | null = null;
  let changeSince: string | null = null;
  let priceChange: number | null = null;
  if (isCash) {
    dayChange = 0;
    dayChangePct = 0;
  } else if (h.price !== null && h.priceDate !== null) {
    const prev = previousPrice(prices, h.securityId, h.priceDate);
    if (prev) {
      dayChange = cents(h.quantity * (h.price - prev.price));
      dayChangePct = pct(h.price - prev.price, prev.price);
      changeSince = prev.priceDate;
      priceChange = perShare(h.price - prev.price);
    }
  }
  const costBasis = h.costBasis ?? (isCash ? h.value : null);
  const gain = h.value !== null && costBasis !== null ? cents(h.value - costBasis) : null;
  return {
    securityId: h.securityId,
    ticker: security?.ticker ?? null,
    name: security?.name ?? security?.ticker ?? "Unknown security",
    type: security?.type ?? null,
    isCash,
    quantity: h.quantity,
    price: h.price,
    priceDate: h.priceDate,
    priceChange,
    value: h.value,
    percentOfAccount: null,
    costBasis,
    averageCost: averageCostOf(costBasis, h.quantity, isCash),
    gain,
    gainPct: gain !== null && costBasis !== null ? pct(gain, costBasis) : null,
    dayChange,
    dayChangePct,
    changeSince,
    priceSource: "brokerage",
    priceAsOf: null,
  };
}

/**
 * Stored rows → what Net Worth shows: each account's value, the day's change,
 * gain against cost basis, and its holdings, largest first with Cash last.
 *
 * An account's value is the bank's own balance — the same figure its linked
 * Stash account shows — falling back to the sum of its holdings, then moved
 * by however far live quotes (`live`, keyed by ticker) have moved its holdings
 * off the brokerage's prices. Cash comes from the brokerage's own figures
 * either way. Its day's change is known only when every non-cash holding's
 * is; a partial sum would understate a bad day as easily as a good one.
 */
export function summarizeInvestments(input: {
  accounts: StoredInvestmentAccount[];
  holdings: StoredHolding[];
  securities: StoredSecurity[];
  prices: StoredPrice[];
  live?: Record<string, LiveQuote>;
}): InvestmentsSummary {
  const securityById = new Map(input.securities.map((s) => [s.securityId, s]));

  const accounts: AccountView[] = input.accounts.map((a) => {
    const stored = input.holdings.filter((h) => h.accountId === a.accountId);
    const priced = stored.map((h) => {
      const security = securityById.get(h.securityId);
      const ticker = security?.ticker?.trim().toUpperCase();
      return holdingView(h, security, input.prices, ticker ? input.live?.[ticker] : undefined);
    });
    // With live quotes, "today" is their session. A holding the brokerage
    // hasn't priced for that session yet — a mutual fund, whose NAV comes
    // once a day after the close — is unchanged for it, as brokerages show
    // it, rather than carrying an older session's move into today's.
    const session = maxDate(priced.filter((h) => h.priceSource !== "brokerage").map((h) => h.priceDate));
    const listed = priced.map((h) =>
      session && !h.isCash && h.priceSource === "brokerage" && (h.priceDate === null || h.priceDate < session)
        ? { ...h, dayChange: 0, dayChangePct: 0, priceChange: 0, changeSince: null, pendingToday: true }
        : h,
    );

    // The brokerage's own figures: what its listed holdings were worth.
    const listedValue = stored.length > 0 && stored.every((h) => h.value !== null)
      ? cents(stored.reduce((s, h) => s + (h.value as number), 0))
      : null;
    // How far live quotes have moved the listed holdings off those figures.
    let liveMove = 0;
    stored.forEach((h, i) => {
      const view = listed[i];
      if (view.priceSource !== "brokerage" && view.value !== null && h.value !== null) liveMove += view.value - h.value;
    });
    const base = a.balance ?? listedValue;
    const value = base === null ? null : cents(base + liveMove);
    // Cash: what it lists as cash, plus the balance beyond everything it
    // lists (a core position it leaves out). One line, so the lines add up.
    const listedCash = listed.filter((h) => h.isCash);
    // From the brokerage's balance, never the live-moved value: a live gain isn't cash.
    const unlisted = base !== null && listedValue !== null && base - listedValue >= 0.01 ? base - listedValue : 0;
    const cash = cents(listedCash.reduce((s, h) => s + (h.value ?? 0), 0) + unlisted);
    const cashTickers = listedCash
      .map((h) => h.ticker)
      .filter((t): t is string => !!t && !t.toUpperCase().startsWith("CUR:"));
    const holdings = [
      ...listed.filter((h) => !h.isCash).sort((x, y) => (y.value ?? 0) - (x.value ?? 0)),
      ...(cash >= 0.01 ? [cashLine(cash, cashTickers)] : []),
    ].map((h) => ({ ...h, percentOfAccount: value !== null && h.value !== null ? pct(h.value, value) : null }));

    // Gain is the invested positions' (cash gains nothing), and its percent
    // is against what they cost — cash in the base would only dilute it.
    const invested = holdings.filter((h) => !h.isCash);
    const known = invested.filter((h) => h.gain !== null);
    const gain = known.length > 0 ? cents(known.reduce((s, h) => s + (h.gain as number), 0)) : null;
    const costBasis = known.length > 0 ? cents(known.reduce((s, h) => s + (h.costBasis as number), 0)) : null;

    const moving = holdings.filter((h) => !h.isCash && (h.value ?? 0) !== 0);
    const dayKnown = holdings.length > 0 && moving.every((h) => h.dayChange !== null);
    const dayChange = dayKnown ? cents(holdings.reduce((s, h) => s + (h.dayChange ?? 0), 0)) : null;

    return {
      accountId: a.accountId,
      itemId: a.itemId,
      institution: a.institution,
      name: a.name,
      mask: a.mask,
      subtype: a.subtype,
      linkedAccountId: a.linkedAccountId,
      value,
      valueAsOf: a.balanceAsOf,
      costBasis,
      gain,
      gainPct: gain !== null && costBasis !== null ? pct(gain, costBasis) : null,
      gainComplete: invested.length > 0 && known.length === invested.length,
      dayChange,
      dayChangePct: dayChange !== null && value !== null ? pct(dayChange, value - dayChange) : null,
      changeSince: dayKnown ? maxDate(holdings.map((h) => h.changeSince)) : null,
      priceDate: maxDate(holdings.map((h) => h.priceDate)),
      live: listed.some((h) => h.priceSource !== "brokerage"),
      baseValue: base === null ? null : cents(base),
      extended: combineExtended(
        holdings.flatMap((h) => (h.extended ? [h.extended] : [])),
        value,
      ),
      holdings,
    };
  });
  accounts.sort((x, y) => (y.value ?? 0) - (x.value ?? 0));

  const value = cents(accounts.reduce((s, a) => s + (a.value ?? 0), 0));
  const withHoldings = accounts.filter((a) => a.holdings.length > 0);
  const dayKnown = withHoldings.length > 0 && withHoldings.every((a) => a.dayChange !== null);
  const dayChange = dayKnown ? cents(withHoldings.reduce((s, a) => s + (a.dayChange as number), 0)) : null;
  const gains = accounts.filter((a) => a.gain !== null && a.costBasis !== null);
  const gainTotal = gains.length > 0 ? cents(gains.reduce((s, a) => s + (a.gain as number), 0)) : null;
  const basisTotal = gains.reduce((s, a) => s + (a.costBasis as number), 0);
  return {
    accounts,
    totals: {
      value,
      dayChange,
      dayChangePct: dayChange !== null ? pct(dayChange, value - dayChange) : null,
      extended: combineExtended(
        accounts.flatMap((a) => (a.extended ? [a.extended] : [])),
        value,
      ),
      gain: gainTotal,
      gainPct: gainTotal !== null ? pct(gainTotal, basisTotal) : null,
      unlinkedValue: cents(accounts.filter((a) => !a.linkedAccountId).reduce((s, a) => s + (a.value ?? 0), 0)),
      priceDate: maxDate(accounts.map((a) => a.priceDate)),
      changeSince: dayKnown ? maxDate(accounts.map((a) => a.changeSince)) : null,
    },
  };
}

// ---- the fetch's own state ----------------------------------------------------

/**
 * What a failed holdings fetch means. Its own state on the connection, never
 * the connection's `status`: a brokerage that hasn't shared holdings is still
 * a working connection for everything else.
 */
export type InvestmentsState = "ok" | "not_ready" | "consent_required" | "unavailable" | "login_required" | "error";

const CONSENT_CODES = new Set(["ADDITIONAL_CONSENT_REQUIRED", "ACCESS_NOT_GRANTED"]);
const UNAVAILABLE_CODES = new Set([
  "PRODUCTS_NOT_SUPPORTED",
  "PRODUCT_NOT_ENABLED",
  "INVALID_PRODUCT",
  "NO_INVESTMENT_ACCOUNTS",
  "NO_INVESTMENT_AUTH_ACCOUNTS",
  "INSTITUTION_NOT_SUPPORTED",
]);
const LOGIN_CODES = new Set([
  "ITEM_LOGIN_REQUIRED",
  "PENDING_EXPIRATION",
  "PENDING_DISCONNECT",
  "INVALID_CREDENTIALS",
  "INSUFFICIENT_CREDENTIALS",
  "USER_PERMISSION_REVOKED",
]);

export function investmentsStateForError(code: string | null): Exclude<InvestmentsState, "ok"> {
  if (!code) return "error";
  if (code === "PRODUCT_NOT_READY") return "not_ready";
  if (CONSENT_CODES.has(code)) return "consent_required";
  if (UNAVAILABLE_CODES.has(code)) return "unavailable";
  if (LOGIN_CODES.has(code)) return "login_required";
  return "error";
}

/**
 * How long after each state Stash asks again on its own. Holdings change
 * about once a market day, so hourly is plenty; a refusal waits a day (a
 * person's "Allow holdings" or Sync now asks at once).
 */
export const HOLDINGS_RETRY_MINUTES: Record<InvestmentsState, number> = {
  ok: 60,
  not_ready: 10,
  error: 60,
  login_required: 360,
  consent_required: 1440,
  unavailable: 1440,
};

// ---- labels (shared by Settings and Net Worth) ------------------------------------

const SUBTYPE_LABELS: Record<string, string> = {
  roth: "Roth IRA",
  ira: "IRA",
  "sep ira": "SEP IRA",
  "simple ira": "SIMPLE IRA",
  "roth 401k": "Roth 401(k)",
  "401k": "401(k)",
  "401a": "401(a)",
  "403b": "403(b)",
  "457b": "457(b)",
  "529": "529",
  brokerage: "Brokerage",
  "non-taxable brokerage account": "Brokerage",
  hsa: "HSA",
  "cash management": "Cash management",
  ugma: "UGMA",
  utma: "UTMA",
};

/** Plaid's subtype → a label: "roth" → "Roth IRA", "hsa" → "HSA". */
export function investmentAccountKind(subtype: string | null): string {
  const s = (subtype ?? "").trim().toLowerCase();
  if (!s) return "Investment";
  return SUBTYPE_LABELS[s] ?? s.charAt(0).toUpperCase() + s.slice(1);
}

/** What to call a holding in a list: its ticker, "Cash" for any cash or money market. */
export function holdingLabel(h: Pick<HoldingView, "ticker" | "isCash" | "name">): string {
  if (h.isCash) return "Cash";
  return h.ticker ?? h.name;
}
