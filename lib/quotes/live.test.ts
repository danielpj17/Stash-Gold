import { describe, expect, it } from "vitest";
import {
  backoffMs,
  carryForward,
  marketPhase,
  needsRefresh,
  nyDate,
  nyMinutes,
  quoteFromSnapshots,
  quotesFromSnapshots,
  quotesLive,
  toProviderSymbol,
  type CacheState,
  type MarketClock,
  type Snapshot,
} from "@/lib/quotes/live";

// Tuesday 2026-12-01. New York is UTC−5 in December: 9:30 ET = 14:30Z.
const bar = (date: string, c: number) => ({ t: `${date}T05:00:00Z`, c });
const openClock = (time: string): MarketClock => ({
  timestamp: `2026-12-01T${time}Z`,
  is_open: true,
  next_close: "2026-12-01T21:00:00Z",
  next_open: "2026-12-02T14:30:00Z",
});
const iexSnap = (trade: { p: number; t: string } | null): Snapshot => ({
  latestTrade: trade,
  dailyBar: bar("2026-12-01", 101),
  prevDailyBar: bar("2026-11-30", 100),
});
// The consolidated feed: every exchange, so its previous close is the official one.
const sipSnap = (trade: { p: number; t: string } | null): Snapshot => ({
  latestTrade: trade,
  dailyBar: bar("2026-12-01", 100.8),
  prevDailyBar: bar("2026-11-30", 100.05),
});

describe("New York time", () => {
  it("reads dates and minutes in New York, not UTC", () => {
    expect(nyDate("2026-12-02T03:00:00Z")).toBe("2026-12-01"); // 10 pm the evening before
    expect(nyDate("2026-12-01T05:00:00Z")).toBe("2026-12-01"); // a daily bar's midnight
    expect(nyMinutes("2026-12-01T14:30:00Z")).toBe(9 * 60 + 30);
  });

  it("tells open, before the bell and closed apart from the clock alone", () => {
    expect(marketPhase(openClock("15:00:00"))).toBe("open");
    expect(
      marketPhase({ timestamp: "2026-12-01T13:00:00Z", is_open: false, next_open: "2026-12-01T14:30:00Z", next_close: "2026-12-01T21:00:00Z" }),
    ).toBe("pre");
    expect(
      marketPhase({ timestamp: "2026-12-05T17:00:00Z", is_open: false, next_open: "2026-12-07T14:30:00Z", next_close: "2026-12-07T21:00:00Z" }),
    ).toBe("closed");
  });
});

describe("quoteFromSnapshots while open", () => {
  it("takes a fresh IEX trade, measured from the official previous close", () => {
    const q = quoteFromSnapshots("VTI", iexSnap({ p: 101, t: "2026-12-01T14:59:00Z" }), sipSnap(null), openClock("15:00:00"));
    expect(q).toEqual({
      symbol: "VTI",
      price: 101,
      priceAsOf: "2026-12-01T14:59:00Z",
      source: "iex",
      sessionDate: "2026-12-01",
      prevClose: 100.05,
      prevSessionDate: "2026-11-30",
    });
  });

  it("prefers a newer consolidated trade over an IEX trade more than 5 minutes old", () => {
    const q = quoteFromSnapshots(
      "VTI",
      iexSnap({ p: 101, t: "2026-12-01T15:00:00Z" }),
      sipSnap({ p: 101.4, t: "2026-12-01T15:05:00Z" }),
      openClock("15:20:00"),
    );
    expect(q).toMatchObject({ price: 101.4, source: "delayed", priceAsOf: "2026-12-01T15:05:00Z" });
  });

  it("keeps an old IEX trade when the consolidated one is older still", () => {
    const q = quoteFromSnapshots(
      "VTI",
      iexSnap({ p: 101, t: "2026-12-01T15:00:00Z" }),
      sipSnap({ p: 100.9, t: "2026-12-01T14:58:00Z" }),
      openClock("15:20:00"),
    );
    expect(q).toMatchObject({ price: 101, source: "iex" });
  });

  it("never counts a pre-market trade: no regular trade yet means unchanged from the previous close", () => {
    const q = quoteFromSnapshots("VTI", iexSnap({ p: 97, t: "2026-12-01T13:00:00Z" }), sipSnap(null), openClock("14:31:00"));
    expect(q).toMatchObject({ price: 100.05, prevClose: 100.05, sessionDate: "2026-12-01", source: "close" });
  });
});

describe("quoteFromSnapshots while closed", () => {
  it("after the close: today's close against yesterday's", () => {
    const clock: MarketClock = {
      timestamp: "2026-12-01T22:00:00Z",
      is_open: false,
      next_open: "2026-12-02T14:30:00Z",
      next_close: "2026-12-02T21:00:00Z",
    };
    const q = quoteFromSnapshots("VTI", iexSnap({ p: 101.2, t: "2026-12-01T21:30:00Z" }), sipSnap(null), clock);
    // The after-hours trade is ignored; the session's (consolidated) close counts.
    expect(q).toMatchObject({ price: 100.8, source: "close", sessionDate: "2026-12-01", prevClose: 100.05, priceAsOf: null });
  });

  it("on a weekend: the last session's move, labelled with its date", () => {
    const clock: MarketClock = {
      timestamp: "2026-12-05T17:00:00Z",
      is_open: false,
      next_open: "2026-12-07T14:30:00Z",
      next_close: "2026-12-07T21:00:00Z",
    };
    const friday: Snapshot = { dailyBar: bar("2026-12-04", 105), prevDailyBar: bar("2026-12-03", 104) };
    expect(quoteFromSnapshots("VTI", friday, undefined, clock)).toMatchObject({
      price: 105,
      sessionDate: "2026-12-04",
      prevClose: 104,
      prevSessionDate: "2026-12-03",
    });
  });

  it("before the bell: skips today's pre-market bar, and says the move is unknown when the bars stop there", () => {
    const clock: MarketClock = {
      timestamp: "2026-12-01T13:00:00Z",
      is_open: false,
      next_open: "2026-12-01T14:30:00Z",
      next_close: "2026-12-01T21:00:00Z",
    };
    const q = quoteFromSnapshots("VTI", { dailyBar: bar("2026-12-01", 99), prevDailyBar: bar("2026-11-30", 100) }, undefined, clock);
    expect(q).toMatchObject({ price: 100, sessionDate: "2026-11-30", prevClose: null, prevSessionDate: null });
  });
});

describe("symbols", () => {
  it("maps Plaid's tickers to the provider's", () => {
    expect(toProviderSymbol("BRK-B")).toBe("BRK.B");
    expect(toProviderSymbol("brk/b")).toBe("BRK.B");
    expect(toProviderSymbol(" VTI ")).toBe("VTI");
    expect(toProviderSymbol("CUR:USD")).toBeNull();
    expect(toProviderSymbol("")).toBeNull();
    expect(toProviderSymbol(null)).toBeNull();
  });

  it("prices stocks and ETFs live, never mutual funds or cash", () => {
    expect(quotesLive({ type: "etf", isCash: false, ticker: "VTI" })).toBe(true);
    expect(quotesLive({ type: "equity", isCash: false, ticker: "BRK-B" })).toBe(true);
    expect(quotesLive({ type: "mutual fund", isCash: false, ticker: "EXMFX" })).toBe(false);
    expect(quotesLive({ type: "etf", isCash: true, ticker: "VTI" })).toBe(false);
    expect(quotesLive({ type: "equity", isCash: false, ticker: null })).toBe(false);
  });

  it("keys quotes by Stash's ticker and leaves out what the provider didn't return", () => {
    const quotes = quotesFromSnapshots(
      ["BRK-B", "VTI", "GONE"],
      { "BRK.B": iexSnap({ p: 101, t: "2026-12-01T14:59:00Z" }), VTI: iexSnap({ p: 101, t: "2026-12-01T14:59:00Z" }) },
      null,
      openClock("15:00:00"),
    );
    expect(Object.keys(quotes).sort()).toEqual(["BRK-B", "VTI"]);
    expect(quotes["BRK-B"]).toMatchObject({ symbol: "BRK-B", price: 101, prevClose: 100 });
  });
});

describe("carryForward", () => {
  const monday = {
    symbol: "VTI",
    price: 101,
    priceAsOf: null,
    source: "close" as const,
    sessionDate: "2026-11-30",
    prevClose: 100,
    prevSessionDate: "2026-11-27",
  };

  it("keeps the last fetch's previous close for the same session when the new one lost it", () => {
    const preBell = { ...monday, prevClose: null, prevSessionDate: null };
    expect(carryForward({ VTI: preBell }, { VTI: monday }).VTI).toMatchObject({ prevClose: 100, prevSessionDate: "2026-11-27" });
  });

  it("never carries across sessions, nor over a previous close the new quote has", () => {
    const tuesday = { ...monday, sessionDate: "2026-12-01", prevClose: null, prevSessionDate: null };
    expect(carryForward({ VTI: tuesday }, { VTI: monday }).VTI.prevClose).toBeNull();
    const fresh = { ...monday, prevClose: 99.5 };
    expect(carryForward({ VTI: fresh }, { VTI: monday }).VTI.prevClose).toBe(99.5);
    expect(carryForward({ VTI: fresh }, null).VTI.prevClose).toBe(99.5);
  });
});

describe("the shared cache's rules", () => {
  const NOW = Date.parse("2026-12-01T15:00:00Z");
  const fresh: CacheState = {
    fetchedAt: "2026-12-01T14:59:30Z",
    fetchedOpen: true,
    clock: openClock("14:59:30"),
    symbols: ["VTI", "BRK-B"],
    backoffUntil: null,
  };

  it("refreshes when empty, a symbol is new, or the minute is up while open", () => {
    expect(needsRefresh(null, ["VTI"], NOW)).toBe(true);
    expect(needsRefresh(fresh, ["VTI"], NOW)).toBe(false);
    expect(needsRefresh(fresh, ["VTI", "NEW"], NOW)).toBe(true);
    expect(needsRefresh({ ...fresh, fetchedAt: "2026-12-01T14:58:00Z" }, ["VTI"], NOW)).toBe(true);
  });

  it("never refreshes inside a back-off, even with nothing cached yet", () => {
    expect(needsRefresh({ ...fresh, fetchedAt: "2026-12-01T14:00:00Z", backoffUntil: "2026-12-01T15:01:00Z" }, ["VTI"], NOW)).toBe(
      false,
    );
    expect(needsRefresh({ ...fresh, fetchedAt: null, symbols: [], backoffUntil: "2026-12-01T15:01:00Z" }, ["VTI"], NOW)).toBe(false);
  });

  it("re-reads once the market opens or closes, then once after the close, then rarely", () => {
    const closeClock: MarketClock = {
      timestamp: "2026-12-01T21:05:00Z",
      is_open: false,
      next_open: "2026-12-02T14:30:00Z",
      next_close: "2026-12-02T21:00:00Z",
    };
    const after = Date.parse("2026-12-01T21:10:00Z");
    // Fetched during the session, and the close has passed: the clock is out of date.
    expect(needsRefresh(fresh, ["VTI"], after)).toBe(true);
    // Fetched during the session with a current clock (closed): once more to catch the close.
    expect(needsRefresh({ ...fresh, clock: closeClock, fetchedAt: "2026-12-01T21:05:00Z" }, ["VTI"], after)).toBe(true);
    // Fetched after the close: nothing new until CLOSED_TTL_MS.
    const settled = { ...fresh, clock: closeClock, fetchedOpen: false, fetchedAt: "2026-12-01T21:06:00Z" };
    expect(needsRefresh(settled, ["VTI"], after)).toBe(false);
    expect(needsRefresh(settled, ["VTI"], Date.parse("2026-12-02T04:00:00Z"))).toBe(true);
  });

  it("backs off 30 s, doubling to a 10-minute cap", () => {
    expect(backoffMs(1, 0.5)).toBe(30_000);
    expect(backoffMs(3, 0.5)).toBe(120_000);
    expect(backoffMs(20, 0.5)).toBe(600_000);
    expect(backoffMs(1, 0)).toBe(24_000);
    expect(backoffMs(1, 1)).toBe(36_000);
  });
});
