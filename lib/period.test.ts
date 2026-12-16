import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  currentMonth,
  daysToShow,
  firstMonthOf,
  periodLabel,
  periodShortLabel,
  periodTileLabel,
  pickableRange,
  rowDay,
  rowInPeriod,
  stepMonth,
} from "@/lib/period";

const realTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Denver";
});
afterAll(() => {
  process.env.TZ = realTz;
});

// 7:30 PM on Dec 31 in Denver, already Jan 1 in UTC.
const NYE_EVENING = "2027-01-01T02:30:00.000Z";
// 12:30 AM on Jan 1 in Denver.
const NEW_YEAR = "2027-01-01T07:30:00.000Z";

describe("which month a row belongs to", () => {
  it("files a Dec 31 evening purchase in December, not UTC's January", () => {
    const row = { date: "2026-12-31", timestamp: NYE_EVENING, month: "12" };
    expect(rowInPeriod(row, "2026-12")).toBe(true);
    expect(rowInPeriod(row, "2026")).toBe(true);
    expect(rowInPeriod(row, "2027-01")).toBe(false);
    expect(rowInPeriod(row, "2027")).toBe(false);
  });

  it("files a Jan 1 purchase in the new year only", () => {
    const row = { date: "2027-01-01", timestamp: NEW_YEAR, month: "1" };
    expect(rowInPeriod(row, "2027-01")).toBe(true);
    expect(rowInPeriod(row, "2026-01")).toBe(false);
    expect(rowInPeriod(row, "2026")).toBe(false);
  });

  it("gives the same answers with the date stripped (TRANSACTIONS_EMIT_DATE=false)", () => {
    expect(rowDay({ timestamp: NYE_EVENING, month: "12" })).toBe("2026-12-31");
    expect(rowDay({ timestamp: NEW_YEAR, month: "1" })).toBe("2027-01-01");
    expect(rowDay({ timestamp: "2026-07-15T18:00:00.000Z", month: "7" })).toBe("2026-07-15");
  });

  it("trusts the household's month over a device in another timezone", () => {
    process.env.TZ = "Asia/Tokyo"; // the device's clock already reads Jan 1
    expect(rowDay({ timestamp: NYE_EVENING, month: "12" })).toBe("2026-12-31");
    process.env.TZ = "Pacific/Honolulu"; // still Dec 31 here
    expect(rowDay({ timestamp: NEW_YEAR, month: "1" })).toBe("2027-01-01");
    process.env.TZ = "America/Denver";
  });

  it("has no month for a row with no readable date", () => {
    expect(rowDay({})).toBeNull();
    expect(rowInPeriod({ timestamp: "nonsense", month: "1" }, "2027-01")).toBe(false);
  });

  it("finds the month Stash started", () => {
    expect(firstMonthOf([{ date: "2026-04-02" }, { date: "2026-03-30" }], [{ date: "2026-05-01" }])).toBe("2026-03");
    expect(firstMonthOf([], [])).toBeNull();
  });
});

describe("this month", () => {
  it("follows the device's clock across New Year", () => {
    expect(currentMonth(new Date(NYE_EVENING))).toBe("2026-12");
    expect(currentMonth(new Date(NEW_YEAR))).toBe("2027-01");
    expect(currentMonth(new Date("2028-01-01T07:30:00Z"))).toBe("2028-01");
  });

  it("shows days up to today, else the whole month (leap years included)", () => {
    const now = new Date("2027-01-05T19:00:00Z");
    expect(daysToShow("2027-01", now)).toEqual([1, 2, 3, 4, 5]);
    expect(daysToShow("2026-01", now)).toHaveLength(31);
    expect(daysToShow("2026-02", now)).toHaveLength(28);
    expect(daysToShow("2028-02", now)).toHaveLength(29);
  });
});

describe("stepping and the picker's range", () => {
  it("crosses New Year both ways", () => {
    expect(stepMonth("2026-12", 1)).toBe("2027-01");
    expect(stepMonth("2027-01", -1)).toBe("2026-12");
    expect(stepMonth("2026-09", 1)).toBe("2026-10");
  });

  it("steps from a Full Year into that year", () => {
    expect(stepMonth("2027", -1)).toBe("2027-12");
    expect(stepMonth("2027", 1)).toBe("2027-01");
  });

  it("runs from the first year with transactions through next year", () => {
    expect(pickableRange("2026-03", "2026-12")).toEqual({ min: "2026-01", max: "2027-12" });
    expect(pickableRange("2026-03", "2028-01")).toEqual({ min: "2026-01", max: "2029-12" });
    expect(pickableRange(null, "2028-06")).toEqual({ min: "2028-01", max: "2029-12" });
  });
});

describe("labels", () => {
  it("names the year", () => {
    expect([periodLabel("2026-12"), periodLabel("2027")]).toEqual(["December 2026", "Full Year 2027"]);
    expect([periodShortLabel("2026-12"), periodShortLabel("2027")]).toEqual(["Dec 2026", "Year 2027"]);
  });

  it("leaves this year off the Cash Flow tile", () => {
    expect(periodTileLabel("2026-12", "2026-12")).toBe("Dec");
    expect(periodTileLabel("2026-12", "2027-01")).toBe("Dec 2026");
    expect(periodTileLabel("2026", "2026-12")).toBe("Full year");
    expect(periodTileLabel("2026", "2027-01")).toBe("Full year 2026");
  });
});
