#!/usr/bin/env node
/**
 * Checks Alpaca's free market data before trusting it (lib/quotes/alpaca.ts):
 * the market clock, then snapshots from both feeds Stash uses. Read-only.
 *
 *   node --env-file=.env.local scripts/verify-alpaca.mjs [SYMBOLS]
 *
 * SYMBOLS is comma-separated (default VTI,VXUS,BRK.B). Needs ALPACA_API_KEY_ID
 * and ALPACA_API_SECRET_KEY (a paper-trading account's keys). Never prints them.
 *
 * What to look for:
 *   - delayed_sip answers on the free plan (Stash's official previous close).
 *     If it's refused, Stash falls back to IEX's own bars.
 *   - prevDailyBar.c matches the official close (e.g. the brokerage's).
 *   - The daily bar dates are New York trading days.
 */

const KEY = process.env.ALPACA_API_KEY_ID;
const SECRET = process.env.ALPACA_API_SECRET_KEY;
if (!KEY || !SECRET) {
  console.error("Set ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (e.g. in .env.local) first.");
  process.exit(1);
}
const symbols = (process.argv[2] ?? "VTI,VXUS,BRK.B")
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

async function get(url) {
  const res = await fetch(url, {
    headers: { "APCA-API-KEY-ID": KEY, "APCA-API-SECRET-KEY": SECRET, Accept: "application/json" },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const nyDate = (iso) =>
  iso
    ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso))
    : "—";
const nyTime = (iso) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";

async function main() {
  const clock = await get("https://paper-api.alpaca.markets/v2/clock");
  if (clock.status !== 200) {
    console.log(`clock: HTTP ${clock.status} ${clock.body?.message ?? ""}`);
  } else {
    const c = clock.body;
    console.log(`clock: ${c.is_open ? "OPEN" : "closed"} · now ${nyTime(c.timestamp)} ET · next open ${nyTime(c.next_open)} · next close ${nyTime(c.next_close)}`);
  }

  for (const feed of ["iex", "delayed_sip"]) {
    const url = `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${encodeURIComponent(symbols.join(","))}&feed=${feed}`;
    const res = await get(url);
    console.log(`\nfeed=${feed}: HTTP ${res.status}${res.status !== 200 ? ` ${res.body?.message ?? ""}` : ""}`);
    if (res.status !== 200) continue;
    const map = res.body.snapshots ?? res.body;
    const rows = symbols.map((s) => {
      const snap = map[s];
      if (!snap) return { symbol: s, missing: "not returned" };
      return {
        symbol: s,
        trade: snap.latestTrade?.p ?? null,
        "trade at (ET)": nyTime(snap.latestTrade?.t),
        "daily bar": `${nyDate(snap.dailyBar?.t)} c=${snap.dailyBar?.c ?? "—"}`,
        "prev daily bar": `${nyDate(snap.prevDailyBar?.t)} c=${snap.prevDailyBar?.c ?? "—"}`,
      };
    });
    console.table(rows);
  }
}

main().catch((err) => {
  console.error("failed:", err.message);
  process.exit(1);
});
