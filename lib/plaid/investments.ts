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
 * changes the value but is not a gain. The first day has no previous price,
 * so its change is unknown (null), never a guess.
 */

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

/** Plaid writes cash as a security of type "cash" (ticker CUR:USD) or flags a money market fund. */
function isCashSecurity(s: Pick<PlaidSecurity, "type" | "is_cash_equivalent" | "ticker_symbol"> | undefined): boolean {
  if (!s) return false;
  return s.is_cash_equivalent === true || s.type === "cash" || (s.ticker_symbol ?? "").toUpperCase().startsWith("CUR:");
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
): { holdings: HoldingRow[]; securities: SecurityRow[]; prices: PriceRow[]; values: ValueRow[] } {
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
    // The price's own date: the brokerage's, else Plaid's close for the same
    // price, else the day it was fetched (which reads a weekend as a flat day).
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
          : (dayOf(h.institution_price_as_of) ?? dayOf(h.institution_price_datetime) ?? closeDate ?? opts.today),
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

  // Each investment account's value today: its holdings, else the balance.
  const values: ValueRow[] = [];
  for (const a of res.accounts ?? []) {
    if (!a?.account_id || (a.type && a.type !== "investment")) continue;
    if (opts.accountIds && !opts.accountIds.has(a.account_id)) continue;
    const own = holdings.filter((h) => h.accountId === a.account_id);
    let value: number | null = null;
    let costBasis: number | null = null;
    if (own.length > 0 && own.every((h) => h.value !== null)) {
      value = cents(own.reduce((s, h) => s + (h.value as number), 0));
      let basis = 0;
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
      const current = finite(a.balances?.current);
      value = current === null ? null : cents(current);
    }
    if (value !== null) values.push({ accountId: a.account_id, valueDate: opts.today, value, costBasis });
  }

  return { holdings, securities, prices: [...priceBySecurity.values()], values };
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
  value: number | null;
  costBasis: number | null;
  gain: number | null;
  gainPct: number | null;
  /** Market movement since the previous stored price; null while unknown. */
  dayChange: number | null;
  dayChangePct: number | null;
  /** The date of the price `dayChange` is measured from. */
  changeSince: string | null;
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
  holdings: HoldingView[];
};

export type InvestmentsSummary = {
  accounts: AccountView[];
  totals: {
    value: number;
    dayChange: number | null;
    dayChangePct: number | null;
    gain: number | null;
    /** Accounts no Stash account counts yet — what Net Worth adds on its own. */
    unlinkedValue: number;
    priceDate: string | null;
    changeSince: string | null;
  };
};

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

function maxDate(dates: Array<string | null>): string | null {
  let best: string | null = null;
  for (const d of dates) if (d && (!best || d > best)) best = d;
  return best;
}

export function holdingView(h: StoredHolding, security: StoredSecurity | undefined, prices: StoredPrice[]): HoldingView {
  const isCash = security?.isCash === true;
  let dayChange: number | null = null;
  let dayChangePct: number | null = null;
  let changeSince: string | null = null;
  if (isCash) {
    dayChange = 0;
    dayChangePct = 0;
  } else if (h.price !== null && h.priceDate !== null) {
    const prev = previousPrice(prices, h.securityId, h.priceDate);
    if (prev) {
      dayChange = cents(h.quantity * (h.price - prev.price));
      dayChangePct = pct(h.price - prev.price, prev.price);
      changeSince = prev.priceDate;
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
    value: h.value,
    costBasis,
    gain,
    gainPct: gain !== null && costBasis !== null ? pct(gain, costBasis) : null,
    dayChange,
    dayChangePct,
    changeSince,
  };
}

/**
 * Stored rows → what Net Worth shows: each account's value, the day's change,
 * gain against cost basis, and its holdings, largest first.
 *
 * An account's value is the bank's own balance — the same figure its linked
 * Stash account shows — falling back to the sum of its holdings. Its day's
 * change is known only when every non-cash holding's is; a partial sum would
 * understate a bad day as easily as a good one.
 */
export function summarizeInvestments(input: {
  accounts: StoredInvestmentAccount[];
  holdings: StoredHolding[];
  securities: StoredSecurity[];
  prices: StoredPrice[];
}): InvestmentsSummary {
  const securityById = new Map(input.securities.map((s) => [s.securityId, s]));

  const accounts: AccountView[] = input.accounts.map((a) => {
    const holdings = input.holdings
      .filter((h) => h.accountId === a.accountId)
      .map((h) => holdingView(h, securityById.get(h.securityId), input.prices))
      .sort((x, y) => (y.value ?? 0) - (x.value ?? 0));

    const holdingsValue = holdings.length > 0 && holdings.every((h) => h.value !== null)
      ? cents(holdings.reduce((s, h) => s + (h.value as number), 0))
      : null;
    const value = a.balance ?? holdingsValue;

    const known = holdings.filter((h) => h.gain !== null);
    const gain = known.length > 0 ? cents(known.reduce((s, h) => s + (h.gain as number), 0)) : null;
    const costBasis = known.length > 0 ? cents(known.reduce((s, h) => s + (h.costBasis as number), 0)) : null;

    const moving = holdings.filter((h) => !h.isCash && (h.value ?? 0) !== 0);
    const dayKnown = holdings.length > 0 && moving.every((h) => h.dayChange !== null);
    const dayChange = dayKnown ? cents(holdings.reduce((s, h) => s + (h.dayChange ?? 0), 0)) : null;
    const base = holdingsValue ?? value;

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
      gainComplete: holdings.length > 0 && known.length === holdings.length,
      dayChange,
      dayChangePct: dayChange !== null && base !== null ? pct(dayChange, base - dayChange) : null,
      changeSince: dayKnown ? maxDate(holdings.map((h) => h.changeSince)) : null,
      priceDate: maxDate(holdings.map((h) => h.priceDate)),
      holdings,
    };
  });
  accounts.sort((x, y) => (y.value ?? 0) - (x.value ?? 0));

  const value = cents(accounts.reduce((s, a) => s + (a.value ?? 0), 0));
  const withHoldings = accounts.filter((a) => a.holdings.length > 0);
  const dayKnown = withHoldings.length > 0 && withHoldings.every((a) => a.dayChange !== null);
  const dayChange = dayKnown ? cents(withHoldings.reduce((s, a) => s + (a.dayChange as number), 0)) : null;
  const gains = accounts.filter((a) => a.gain !== null);
  return {
    accounts,
    totals: {
      value,
      dayChange,
      dayChangePct: dayChange !== null ? pct(dayChange, value - dayChange) : null,
      gain: gains.length > 0 ? cents(gains.reduce((s, a) => s + (a.gain as number), 0)) : null,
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

/** What to call a holding in a list: its ticker, "Cash" for cash. */
export function holdingLabel(h: Pick<HoldingView, "ticker" | "isCash" | "name">): string {
  if (h.isCash && (!h.ticker || h.ticker.toUpperCase().startsWith("CUR:"))) return "Cash";
  return h.ticker ?? h.name;
}
