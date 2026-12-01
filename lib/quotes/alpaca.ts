import type { MarketClock, Snapshot, SnapshotBar } from "@/lib/quotes/live";

/**
 * Alpaca Market Data — the live-price provider. Server-only: the keys never
 * reach a browser. Plain `fetch`; nothing here needs the SDK.
 *
 * Free "Basic" plan, with the keys of a paper-trading account (an email is
 * all it takes):
 *   - feed=iex          real time, but the IEX exchange only. The live price.
 *   - feed=delayed_sip  every US exchange, 15 minutes delayed. The previous
 *                       close (the official one), and a fallback price.
 *   - feed=sip          NOT allowed on Basic within 15 minutes: only for the
 *                       year of daily bars (52-week range), asked with NO
 *                       `end` — the provider then stops 15 minutes back on
 *                       its own. (A date-only `end` means that whole day and
 *                       is refused as too recent.)
 * One snapshots call covers every symbol (chunked at 100). 200 calls a minute.
 * The market clock and calendar (holidays, early closes) are the paper
 * Trading API's.
 *
 * LICENSE: Basic is market data for the account holder's own, non-commercial
 * use — here, one household's own Stash. If this deployment ever serves people
 * outside that household, this source needs a different license (Alpaca's
 * Broker API or a business plan) before it is shown to them.
 */

const DATA_URL = "https://data.alpaca.markets";
const TRADING_URL = "https://paper-api.alpaca.markets";
const CHUNK = 100;

export type Feed = "iex" | "delayed_sip";

export class QuoteProviderError extends Error {
  constructor(
    readonly status: number,
    /** The provider's own short message — never secrets; logged for 401/403/422. */
    readonly detail: string,
  ) {
    super(`Alpaca HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "QuoteProviderError";
  }
}

export function alpacaConfigured(): boolean {
  return Boolean(process.env.ALPACA_API_KEY_ID && process.env.ALPACA_API_SECRET_KEY);
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      "APCA-API-KEY-ID": process.env.ALPACA_API_KEY_ID ?? "",
      "APCA-API-SECRET-KEY": process.env.ALPACA_API_SECRET_KEY ?? "",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
  });
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { message?: unknown };
      detail = typeof body.message === "string" ? body.message.slice(0, 200) : "";
    } catch {
      // not JSON
    }
    throw new QuoteProviderError(res.status, detail);
  }
  return (await res.json()) as T;
}

/** Snapshots for `symbols` (Alpaca's own symbols, e.g. BRK.B), keyed by symbol. */
export async function getSnapshots(symbols: string[], feed: Feed): Promise<Record<string, Snapshot>> {
  const out: Record<string, Snapshot> = {};
  for (let i = 0; i < symbols.length; i += CHUNK) {
    const list = symbols.slice(i, i + CHUNK).join(",");
    const res = await get<Record<string, Snapshot> | { snapshots?: Record<string, Snapshot> }>(
      `${DATA_URL}/v2/stocks/snapshots?symbols=${encodeURIComponent(list)}&feed=${feed}`,
    );
    // The multi-symbol endpoint answers keyed by symbol; tolerate a wrapper.
    const map = (res as { snapshots?: Record<string, Snapshot> }).snapshots ?? (res as Record<string, Snapshot>);
    for (const [symbol, snap] of Object.entries(map ?? {})) if (snap && typeof snap === "object") out[symbol] = snap;
  }
  return out;
}

/** Is the market open now, and when it next opens and closes (holidays and early closes included). */
export async function getClock(): Promise<MarketClock> {
  return get<MarketClock>(`${TRADING_URL}/v2/clock`);
}

/** Trading days between two dates (YYYY-MM-DD, inclusive): each day's close and after-hours end. */
export async function getCalendar(start: string, end: string): Promise<Array<{ date?: unknown; close?: unknown; session_close?: unknown }>> {
  const res = await get<unknown>(`${TRADING_URL}/v2/calendar?start=${start}&end=${end}`);
  return Array.isArray(res) ? res : [];
}

/**
 * Split-adjusted daily bars from `start` (YYYY-MM-DD) to 15 minutes ago, every
 * exchange, keyed by symbol. Paged; `calls` counts the requests.
 */
export async function getDailyBars(symbols: string[], start: string): Promise<{ bars: Record<string, SnapshotBar[]>; calls: number }> {
  const bars: Record<string, SnapshotBar[]> = {};
  let calls = 0;
  for (let i = 0; i < symbols.length; i += CHUNK) {
    const list = encodeURIComponent(symbols.slice(i, i + CHUNK).join(","));
    let token: string | null = null;
    do {
      calls += 1;
      const res: { bars?: Record<string, SnapshotBar[]> | null; next_page_token?: string | null } = await get(
        `${DATA_URL}/v2/stocks/bars?symbols=${list}&timeframe=1Day&start=${start}&adjustment=split&feed=sip&limit=10000` +
          (token ? `&page_token=${encodeURIComponent(token)}` : ""),
      );
      for (const [symbol, rows] of Object.entries(res.bars ?? {})) if (Array.isArray(rows)) (bars[symbol] ??= []).push(...rows);
      token = res.next_page_token ?? null;
    } while (token && calls < 50);
  }
  return { bars, calls };
}
