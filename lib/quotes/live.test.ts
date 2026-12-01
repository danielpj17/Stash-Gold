import { describe, expect, it } from "vitest";
import {
  backoffMs,
  carryForward,
  extendedTrade,
  extendedWindow,
  marketPhase,
  rangeOfBars,
  rangesDue,
  sessionsFromCalendar,
  shiftDate,
  withYearRanges,
  type LiveQuote,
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

describe("pre-market and after-hours trading", () => {
  // The consolidated feed's latest minute bar, at a New York wall-clock time (UTC−5 in December).
  const minute = (date: string, et: string, c: number) => {
    const [h, m] = et.split(":").map(Number);
    return { t: new Date(Date.parse(`${date}T00:00:00Z`) + ((h + 5) * 60 + m) * 60_000).toISOString(), c };
  };
  const afterClose: MarketClock = {
    timestamp: "2026-12-01T22:00:00Z", // 5:00 PM
    is_open: false,
    next_open: "2026-12-02T14:30:00Z",
    next_close: "2026-12-02T21:00:00Z",
  };

  it("after the close: the latest after-hours trade, apart from the official close", () => {
    const delayed: Snapshot = { ...sipSnap(null), minuteBar: minute("2026-12-01", "16:44", 101.3) };
    const q = quoteFromSnapshots("VTI", iexSnap(null), delayed, afterClose);
    expect(q).toMatchObject({ price: 100.8, source: "close", sessionDate: "2026-12-01", prevClose: 100.05 });
    expect(q.extended).toEqual({ session: "post", price: 101.3, asOf: minute("2026-12-01", "16:44", 101.3).t });
  });

  it("leaves out the closing auction's minute and regular-session bars: no trade since the close", () => {
    for (const at of ["16:00", "15:59"]) {
      const delayed: Snapshot = { ...sipSnap(null), minuteBar: minute("2026-12-01", at, 100.9) };
      expect(quoteFromSnapshots("VTI", iexSnap(null), delayed, afterClose).extended).toBeNull();
    }
  });

  it("only the consolidated feed counts: IEX's own minute bar is ignored", () => {
    const iex: Snapshot = { ...iexSnap(null), minuteBar: minute("2026-12-01", "16:44", 101.3) };
    expect(quoteFromSnapshots("VTI", iex, sipSnap(null), afterClose).extended).toBeNull();
    expect(quoteFromSnapshots("VTI", iex, undefined, afterClose).extended).toBeNull();
  });

  it("before the bell: today's pre-market trade against the last session's close", () => {
    const clock: MarketClock = {
      timestamp: "2026-12-01T13:00:00Z", // 8:00 AM
      is_open: false,
      next_open: "2026-12-01T14:30:00Z",
      next_close: "2026-12-01T21:00:00Z",
    };
    const delayed: Snapshot = {
      dailyBar: bar("2026-12-01", 99), // started by pre-market trading
      prevDailyBar: bar("2026-11-30", 100),
      minuteBar: minute("2026-12-01", "07:44", 99.5),
    };
    const q = quoteFromSnapshots("VTI", undefined, delayed, clock);
    expect(q).toMatchObject({ price: 100, sessionDate: "2026-11-30" });
    expect(q.extended).toMatchObject({ session: "pre", price: 99.5 });
  });

  it("overnight and over a weekend: the last session's after-hours trade stays", () => {
    const threeAm: MarketClock = {
      timestamp: "2026-12-01T08:00:00Z",
      is_open: false,
      next_open: "2026-12-01T14:30:00Z",
      next_close: "2026-12-01T21:00:00Z",
    };
    const monday: Snapshot = { dailyBar: bar("2026-11-30", 100), prevDailyBar: bar("2026-11-27", 99), minuteBar: minute("2026-11-30", "19:59", 100.4) };
    expect(quoteFromSnapshots("VTI", undefined, monday, threeAm).extended).toMatchObject({ session: "post", price: 100.4 });

    const saturday: MarketClock = {
      timestamp: "2026-12-05T17:00:00Z",
      is_open: false,
      next_open: "2026-12-07T14:30:00Z",
      next_close: "2026-12-07T21:00:00Z",
    };
    const friday: Snapshot = { dailyBar: bar("2026-12-04", 105), prevDailyBar: bar("2026-12-03", 104), minuteBar: minute("2026-12-04", "18:10", 104.2) };
    expect(quoteFromSnapshots("VTI", undefined, friday, saturday).extended).toMatchObject({ session: "post", price: 104.2 });
  });

  it("never while the market is open: today is the live price then", () => {
    const delayed: Snapshot = { ...sipSnap(null), minuteBar: minute("2026-12-01", "08:00", 99) };
    expect(quoteFromSnapshots("VTI", iexSnap({ p: 101, t: "2026-12-01T14:59:00Z" }), delayed, openClock("15:00:00")).extended).toBeUndefined();
  });

  it("dates a bar in New York: a pre-market minute must be today's, an after-hours one the session's", () => {
    // Yesterday's pre-market isn't today's.
    expect(extendedTrade(minute("2026-11-30", "08:00", 99), "2026-11-27", "2026-12-01")).toBeNull();
    expect(extendedTrade(minute("2026-12-01", "08:00", 99), "2026-11-30", "2026-12-01")).toMatchObject({ session: "pre" });
    expect(extendedTrade(minute("2026-12-01", "03:59", 99), "2026-11-30", "2026-12-01")).toBeNull();
    expect(extendedTrade(minute("2026-12-01", "16:01", 99), "2026-12-01", "2026-12-01")).toMatchObject({ session: "post" });
    expect(extendedTrade({ t: null, c: 99 }, "2026-12-01", "2026-12-01")).toBeNull();
  });

  it("knows when that trading is going on, so Net Worth keeps asking", () => {
    const at = (iso: string) => Date.parse(iso);
    expect(extendedWindow(true, null, at("2026-12-01T15:00:00Z"), "2026-12-01")).toBeNull();
    // Tuesday: 8:00 AM is pre-market; 3:00 AM is nothing yet.
    expect(extendedWindow(false, "2026-12-01T14:30:00Z", at("2026-12-01T13:00:00Z"), "2026-11-30")).toBe("pre");
    expect(extendedWindow(false, "2026-12-01T14:30:00Z", at("2026-12-01T08:00:00Z"), "2026-11-30")).toBeNull();
    // After Tuesday's close, until the delayed feed's last trades are in (8:15 PM).
    expect(extendedWindow(false, "2026-12-02T14:30:00Z", at("2026-12-01T22:00:00Z"), "2026-12-01")).toBe("post");
    expect(extendedWindow(false, "2026-12-02T14:30:00Z", at("2026-12-02T01:10:00Z"), "2026-12-01")).toBe("post");
    expect(extendedWindow(false, "2026-12-02T14:30:00Z", at("2026-12-02T01:20:00Z"), "2026-12-01")).toBeNull();
    // A Saturday, a holiday: no session today.
    expect(extendedWindow(false, "2026-12-07T14:30:00Z", at("2026-12-05T17:00:00Z"), "2026-12-04")).toBeNull();
  });
});

describe("early closes (the provider's calendar)", () => {
  // Alpaca's calendar, as it answered for Thanksgiving week 2026.
  const sessions = sessionsFromCalendar([
    { close: "16:00", date: "2026-11-25", open: "09:30", session_close: "2000", session_open: "0400" },
    { close: "13:00", date: "2026-11-27", open: "09:30", session_close: "1700", session_open: "0400" },
    { close: "nonsense", date: "2026-11-30", session_close: "2000" },
  ]);
  // Friday Nov 27 (UTC−5): 1:30 PM = 18:30Z.
  const at = (time: string) => ({ t: `2026-11-27T${time}Z`, c: 101 });

  it("reads each day's close and after-hours end, skipping what doesn't parse", () => {
    expect(sessions).toEqual({
      "2026-11-25": { closeMinutes: 960, endMinutes: 1200 },
      "2026-11-27": { closeMinutes: 780, endMinutes: 1020 },
    });
  });

  it("after an early close, after-hours starts at 1:01 PM and ends at 5:00 PM", () => {
    const hours = sessions["2026-11-27"];
    expect(extendedTrade(at("18:30:00"), "2026-11-27", "2026-11-27", hours)).toMatchObject({ session: "post" });
    expect(extendedTrade(at("18:00:00"), "2026-11-27", "2026-11-27", hours)).toBeNull(); // the 1:00 PM closing auction
    expect(extendedTrade(at("22:30:00"), "2026-11-27", "2026-11-27", hours)).toBeNull(); // 5:30 PM
    // Without the calendar, normal hours: missing, never wrong.
    expect(extendedTrade(at("18:30:00"), "2026-11-27", "2026-11-27")).toBeNull();
  });

  it("a quote picks up its session's hours from the clock", () => {
    const clock: MarketClock = {
      timestamp: "2026-11-27T19:00:00Z",
      is_open: false,
      next_open: "2026-11-30T14:30:00Z",
      next_close: "2026-11-30T21:00:00Z",
      sessions,
    };
    const delayed: Snapshot = { dailyBar: bar("2026-11-27", 100), prevDailyBar: bar("2026-11-25", 99), minuteBar: at("18:30:00") };
    expect(quoteFromSnapshots("VTI", undefined, delayed, clock).extended).toMatchObject({ session: "post", price: 101 });
  });

  it("stops asking every minute 15 minutes after an early close's after-hours ends", () => {
    expect(extendedWindow(false, "2026-11-30T14:30:00Z", Date.parse("2026-11-27T22:10:00Z"), "2026-11-27", sessions)).toBe("post");
    expect(extendedWindow(false, "2026-11-30T14:30:00Z", Date.parse("2026-11-27T22:20:00Z"), "2026-11-27", sessions)).toBeNull();
  });

  it("shifts calendar days across months and years", () => {
    expect(shiftDate("2026-12-01", -365)).toBe("2025-12-01");
    expect(shiftDate("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDate("2026-11-27", -10)).toBe("2026-11-17");
  });
});

describe("the 52-week range", () => {
  const quote = (over: Partial<LiveQuote> = {}): LiveQuote => ({
    symbol: "BRK-B",
    price: 100,
    priceAsOf: null,
    source: "close",
    sessionDate: "2026-12-01",
    prevClose: 99,
    prevSessionDate: "2026-11-30",
    ...over,
  });
  const year = [
    { t: "2025-12-02T05:00:00Z", l: 80, h: 90, c: 85 },
    { t: "2026-06-01T05:00:00Z", l: 95, h: 120, c: 110 },
  ];

  it("is the lowest low and highest high", () => {
    expect(rangeOfBars(year)).toEqual({ low: 80, high: 120 });
    expect(rangeOfBars([])).toBeNull();
    expect(rangeOfBars([{ l: 0, h: 0 }])).toBeNull();
  });

  it("asks for a ticker's year once a New York day", () => {
    const prev = { VTI: quote({ range52Checked: "2026-12-01" }), "BRK-B": quote({ range52Checked: "2026-11-30" }) };
    expect(rangesDue(["VTI", "BRK-B", "NEW", "CUR:USD"], prev, "2026-12-01")).toEqual(["BRK-B", "NEW"]);
  });

  it("uses today's year of bars (keyed by the provider's symbol), widened by the latest session", () => {
    const today = { dailyBar: { t: "2026-12-01T05:00:00Z", l: 98, h: 125, c: 100 } };
    const out = withYearRanges({ "BRK-B": quote() }, null, { "BRK.B": year }, ["BRK-B"], "2026-12-01", {}, { "BRK.B": today });
    expect(out["BRK-B"]).toMatchObject({ range52: { low: 80, high: 125 }, range52Checked: "2026-12-01" });
  });

  it("keeps yesterday's range when today's ask failed, and doesn't ask again today", () => {
    const prev = { "BRK-B": quote({ range52: { low: 80, high: 120 }, range52Checked: "2026-11-30" }) };
    const out = withYearRanges({ "BRK-B": quote() }, prev, null, ["BRK-B"], "2026-12-01", {}, null);
    expect(out["BRK-B"]).toMatchObject({ range52: { low: 80, high: 120 }, range52Checked: "2026-12-01" });
  });

  it("carries a range between asks, and never makes one from today's bar alone", () => {
    const prev = { VTI: quote({ symbol: "VTI", range52: { low: 70, high: 110 }, range52Checked: "2026-12-01" }) };
    const latest = { VTI: { dailyBar: { t: "2026-12-01T05:00:00Z", l: 65, h: 100 } } };
    const out = withYearRanges({ VTI: quote({ symbol: "VTI" }), NEW: quote({ symbol: "NEW" }) }, prev, null, [], "2026-12-01", latest, null);
    expect(out.VTI).toMatchObject({ range52: { low: 65, high: 110 }, range52Checked: "2026-12-01" });
    expect(out.NEW).toMatchObject({ range52: null, range52Checked: null });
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

  it("asks every minute during after-hours and pre-market trading, rarely otherwise", () => {
    const closed: MarketClock = {
      timestamp: "2026-12-01T22:00:00Z",
      is_open: false,
      next_open: "2026-12-02T14:30:00Z",
      next_close: "2026-12-02T21:00:00Z",
    };
    const post: CacheState = { ...fresh, clock: closed, fetchedOpen: false, fetchedAt: "2026-12-01T22:00:00Z", sessionDate: "2026-12-01" };
    expect(needsRefresh(post, ["VTI"], Date.parse("2026-12-01T22:00:30Z"))).toBe(false);
    expect(needsRefresh(post, ["VTI"], Date.parse("2026-12-01T22:01:30Z"))).toBe(true);
    // 9 PM: after-hours is over; the 6-hour rule again.
    const late = { ...post, fetchedAt: "2026-12-02T01:30:00Z" };
    expect(needsRefresh(late, ["VTI"], Date.parse("2026-12-02T02:00:00Z"))).toBe(false);

    const beforeBell: MarketClock = {
      timestamp: "2026-12-01T12:00:00Z",
      is_open: false,
      next_open: "2026-12-01T14:30:00Z",
      next_close: "2026-12-01T21:00:00Z",
    };
    const pre: CacheState = { ...fresh, clock: beforeBell, fetchedOpen: false, fetchedAt: "2026-12-01T13:00:00Z", sessionDate: "2026-11-30" };
    expect(needsRefresh(pre, ["VTI"], Date.parse("2026-12-01T13:00:45Z"))).toBe(false);
    expect(needsRefresh(pre, ["VTI"], Date.parse("2026-12-01T13:02:00Z"))).toBe(true);
  });

  it("backs off 30 s, doubling to a 10-minute cap", () => {
    expect(backoffMs(1, 0.5)).toBe(30_000);
    expect(backoffMs(3, 0.5)).toBe(120_000);
    expect(backoffMs(20, 0.5)).toBe(600_000);
    expect(backoffMs(1, 0)).toBe(24_000);
    expect(backoffMs(1, 1)).toBe(36_000);
  });
});
