import { describe, expect, it } from "vitest";
import {
  changeSince,
  chartPoints,
  momBaseline,
  monthsBefore,
  monthTicks,
  rangeStart,
  thinPoints,
  withLiveToday,
  ytdBaseline,
} from "@/lib/netWorth/chart";
import type { NetWorthHistory } from "@/lib/netWorth/history";

const history: NetWorthHistory = {
  today: "2026-12-04",
  dates: ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-04"],
  recorded: [false, false, true, true],
  totals: {
    netWorth: [100, 110, 120, 130],
    cash: [50, 55, 60, 65],
    investments: [40, 45, 50, 55],
    physical: [20, 20, 20, 20],
    liabilities: [10, 10, 10, 10],
  },
  items: [{ key: "liability:l", bucket: "liabilities", values: [-10, -10, -10, -10] }],
};

describe("dates", () => {
  it("steps back by calendar months, clamped to the month's end", () => {
    expect(monthsBefore("2026-03-31", 1)).toBe("2026-02-28");
    expect(monthsBefore("2026-01-15", 3)).toBe("2025-10-15");
    expect(rangeStart("YTD", "2026-12-04")).toBe("2026-01-01");
    expect(rangeStart("1Y", "2026-12-04")).toBe("2025-12-04");
    expect(rangeStart("ALL", "2026-12-04")).toBeNull();
    expect(ytdBaseline("2026-12-04")).toBe("2025-12-31");
    expect(momBaseline("2026-03-04")).toBe("2026-02-28");
  });
});

describe("changeSince", () => {
  it("measures from the end of the baseline day", () => {
    expect(changeSince(history.dates, history.totals.netWorth, "2026-11-30", 132)).toEqual({
      change: 22,
      pct: 20,
      from: "2026-11-30",
      exact: true,
    });
  });

  it("falls back to the first day when history doesn't reach the baseline", () => {
    expect(changeSince(history.dates, history.totals.netWorth, "2025-12-31", 130)).toMatchObject({
      change: 30,
      from: "2026-11-29",
      exact: false,
    });
  });

  it("has nothing to say with one day of history, or no percent from zero", () => {
    expect(changeSince(["2026-12-04"], [5], "2026-11-30", 5)).toBeNull();
    expect(changeSince(["2026-11-01", "2026-12-04"], [0, 5], "2026-11-30", 5)?.pct).toBeNull();
  });
});

describe("chartPoints", () => {
  it("takes physical assets out of net worth when asked", () => {
    const pts = chartPoints(history, "netWorth", { start: "2026-12-01", excludePhysical: true });
    expect(pts.map((p) => p.value)).toEqual([100, 110]);
    expect(pts.map((p) => p.recorded)).toEqual([true, true]);
  });

  it("draws one line per bucket for All Accounts, and a liability as what's owed", () => {
    const all = chartPoints(history, "all", { start: null, excludePhysical: true });
    expect(all[0]).toEqual({ date: "2026-11-29", recorded: false, cash: 50, investments: 40, liabilities: 10 });
    const one = chartPoints(history, "item:liability:l", { start: null, excludePhysical: false });
    expect(one.map((p) => p.value)).toEqual([10, 10, 10, 10]);
  });

  it("draws one group's total, liabilities as what's owed", () => {
    expect(chartPoints(history, "bucket:cash", { start: null, excludePhysical: false }).map((p) => p.value)).toEqual([50, 55, 60, 65]);
    expect(chartPoints(history, "bucket:liabilities", { start: null, excludePhysical: false }).map((p) => p.value)).toEqual([10, 10, 10, 10]);
  });
});

describe("withLiveToday", () => {
  it("swaps in the page's own today", () => {
    const h = withLiveToday(history, [{ key: "liability:l", value: -12 }], {
      netWorth: 999,
      cash: 1,
      investments: 2,
      physical: 3,
      liabilities: 12,
      assets: 6,
      investable: 3,
    });
    expect(h.totals.netWorth).toEqual([100, 110, 120, 999]);
    expect(h.items[0].values[3]).toBe(-12);
    expect(history.totals.netWorth[3]).toBe(130);
  });
});

describe("thinPoints", () => {
  it("keeps the first and the last", () => {
    const pts = Array.from({ length: 1000 }, (_, i) => i);
    const thin = thinPoints(pts, 50);
    expect(thin).toHaveLength(50);
    expect(thin[0]).toBe(0);
    expect(thin[49]).toBe(999);
  });
});

describe("monthTicks", () => {
  it("ticks the first point of each month on a long range, and leaves short ones alone", () => {
    const days = ["2026-06-01", "2026-06-15", "2026-07-03", "2026-07-20", "2026-08-02", "2026-09-30"];
    expect(monthTicks(days)).toEqual(["2026-06-01", "2026-07-03", "2026-08-02", "2026-09-30"]);
    expect(monthTicks(days, 2)).toEqual(["2026-06-01", "2026-08-02"]);
    expect(monthTicks(["2026-11-01", "2026-12-01"])).toBeUndefined();
  });
});
