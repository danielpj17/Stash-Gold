import type { MarketClock, Snapshot } from "@/lib/quotes/live";

/**
 * Alpaca Market Data — the live-price provider. Server-only: the keys never
 * reach a browser. Plain `fetch`; nothing here needs the SDK.
 *
 * Free "Basic" plan, with the keys of a paper-trading account (an email is
 * all it takes):
 *   - feed=iex          real time, but the IEX exchange only. The live price.
 *   - feed=delayed_sip  every US exchange, 15 minutes delayed. The previous
 *                       close (the official one), and a fallback price.
 *   - feed=sip          NOT allowed on Basic within 15 minutes. Never asked for.
 * One snapshots call covers every symbol (chunked at 100). 200 calls a minute.
 * The market clock (holidays, early closes) is the paper Trading API's.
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
