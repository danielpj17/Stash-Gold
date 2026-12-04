import { describe, expect, it } from "vitest";
import type { StatementBalanceInputs } from "@/lib/statementBalances";
import type { SheetRow, TransferRow } from "@/services/transactionsApi";
import {
  accountDailyDeltas,
  dateRange,
  historyStart,
  rebuildHistory,
  sumValueSeries,
  type HistoryItemInput,
} from "@/lib/netWorth/history";

const row = (account: string, amount: number, date: string, expenseType = "Food", rowId?: string): SheetRow => ({
  account,
  amount,
  date,
  timestamp: `${date}T18:00:00.000Z`,
  expenseType,
  description: "",
  month: "",
  rowId,
});

const transfer = (from: string, to: string, amount: number, date: string, transferRowId?: string): TransferRow => ({
  transferFrom: from,
  transferTo: to,
  amount,
  date,
  timestamp: `${date}T18:00:00.000Z`,
  month: "",
  transferRowId,
});

const inputs = (over: Partial<StatementBalanceInputs> = {}): StatementBalanceInputs => ({
  statements: {},
  reconciledEntryKeys: [],
  transferLegAccounts: {},
  dismissedEntryKeys: [],
  ...over,
});

describe("accountDailyDeltas", () => {
  it("uses every logged entry for an account with no statements", () => {
    const d = accountDailyDeltas({
      accounts: [{ id: "chk" }, { id: "sav" }],
      rows: [row("chk", 20, "2026-11-01"), row("chk", 500, "2026-11-01", "Income"), row("x", 9, "2026-11-01")],
      transfers: [transfer("chk", "sav", 100, "2026-11-02"), transfer("Other", "sav", 7, "2026-11-03")],
      anchors: [],
      statementInputs: null,
    });
    expect(d.chk).toEqual([
      ["2026-11-01", 480],
      ["2026-11-02", -100],
    ]);
    expect(d.sav).toEqual([
      ["2026-11-02", 100],
      ["2026-11-03", 7],
    ]);
  });

  it("uses statement rows, then only uncovered entries after the statement", () => {
    const d = accountDailyDeltas({
      accounts: [{ id: "chk" }],
      rows: [
        row("chk", 10, "2026-11-10"), // covered by the statement period
        row("chk", 20, "2026-11-20", "Food", "r1"), // claimed
        row("chk", 30, "2026-11-21"), // pending, counts
      ],
      transfers: [],
      anchors: [],
      statementInputs: inputs({
        statements: {
          chk: { daily: [["2026-11-05", -40], ["2026-11-15", 200]], lastDate: "2026-11-15", rowCount: 2, directionCheck: { agree: 0, disagree: 0 } },
        },
        reconciledEntryKeys: ["Expenses:r1"],
      }),
    });
    expect(d.chk).toEqual([
      ["2026-11-05", -40],
      ["2026-11-15", 200],
      ["2026-11-21", -30],
    ]);
  });

  it("uses feed lines for a bank-fed account, and statement rows only before them", () => {
    const d = accountDailyDeltas({
      accounts: [{ id: "chk" }],
      rows: [row("chk", 99, "2026-11-25")],
      transfers: [],
      anchors: [],
      statementInputs: inputs({
        statements: {
          chk: { daily: [["2026-10-01", 5], ["2026-11-02", 6]], lastDate: "2026-11-02", rowCount: 2, directionCheck: { agree: 0, disagree: 0 } },
        },
        bankBalances: {
          chk: { balance: 1, current: 1, available: null, limit: null, type: "depository", asOf: "", institution: null, mask: null, stale: false },
        },
      }),
      feedLines: { chk: [{ date: "2026-11-01", amount: -12 }, { date: "2026-11-03", amount: 50 }] },
    });
    expect(d.chk).toEqual([
      ["2026-10-01", 5],
      ["2026-11-01", -12],
      ["2026-11-03", 50],
    ]);
  });
});

describe("rebuildHistory", () => {
  const today = "2026-12-04";
  const start = "2026-12-01";

  it("walks today's balance back through what moved", () => {
    const items: HistoryItemInput[] = [
      { key: "acct:a", bucket: "cash", current: 100, source: { kind: "deltas", deltas: [["2026-12-02", 30], ["2026-12-04", -5], ["2026-12-09", 1]] } },
    ];
    const h = rebuildHistory({ today, start, items, snapshots: [] });
    expect(h.dates).toEqual(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
    // Today 100. Today's −5 and the future +1 happened "today": yesterday = 104; before the 2nd's +30, 74.
    expect(h.items[0].values).toEqual([74, 104, 104, 100]);
    expect(h.totals.netWorth).toEqual([74, 104, 104, 100]);
    expect(h.recorded).toEqual([false, false, false, true]);
  });

  it("carries brokerage values forward and holds the first flat before it", () => {
    const items: HistoryItemInput[] = [
      { key: "plaid:x", bucket: "investments", current: 900, source: { kind: "values", values: [["2026-12-02", 800], ["2026-12-03", 850]] } },
    ];
    expect(rebuildHistory({ today, start, items, snapshots: [] }).items[0].values).toEqual([800, 800, 850, 900]);
  });

  it("counts a manual item from its acquisition date", () => {
    const items: HistoryItemInput[] = [
      { key: "liability:l", bucket: "liabilities", current: -500, source: { kind: "since", since: "2026-12-03" } },
    ];
    const h = rebuildHistory({ today, start, items, snapshots: [] });
    expect(h.items[0].values).toEqual([0, 0, -500, -500]);
    expect(h.totals.liabilities).toEqual([0, 0, 500, 500]);
  });

  it("shows a recorded snapshot whole, but never over today", () => {
    const items: HistoryItemInput[] = [{ key: "acct:a", bucket: "cash", current: 100, source: { kind: "deltas", deltas: [] } }];
    const snap = (date: string, v: number) => ({
      date,
      netWorth: v + 7,
      cash: v,
      investments: 7,
      physical: 0,
      liabilities: 0,
      items: { "acct:a": { b: "cash" as const, v }, "acct:gone": { b: "investments" as const, v: 7 } },
    });
    const h = rebuildHistory({ today, start, items, snapshots: [snap("2026-12-02", 60), snap(today, 1)] });
    expect(h.items[0].values).toEqual([100, 60, 100, 100]);
    expect(h.totals.netWorth).toEqual([100, 67, 100, 100]);
    expect(h.totals.investments).toEqual([0, 7, 0, 0]);
    expect(h.recorded).toEqual([false, true, false, true]);
  });
});

describe("historyStart", () => {
  it("is the earliest movement, value or snapshot — not an acquisition date", () => {
    const items: HistoryItemInput[] = [
      { key: "a", bucket: "cash", current: 0, source: { kind: "deltas", deltas: [["2026-06-01", 1]] } },
      { key: "b", bucket: "investments", current: 0, source: { kind: "values", values: [["2026-09-01", 1]] } },
      { key: "c", bucket: "physical", current: 0, source: { kind: "since", since: "2010-01-01" } },
    ];
    expect(historyStart("2026-12-04", items, [{ date: "2026-07-01" }])).toBe("2026-06-01");
  });

  it("reaches back no further than the cap, and is today with nothing known", () => {
    const items: HistoryItemInput[] = [{ key: "a", bucket: "cash", current: 0, source: { kind: "deltas", deltas: [["2001-01-01", 1]] } }];
    expect(historyStart("2026-12-04", items, [], 10)).toBe("2026-11-24");
    expect(historyStart("2026-12-04", [], [])).toBe("2026-12-04");
  });
});

describe("sumValueSeries", () => {
  it("sums each series' latest value, the first held before it starts", () => {
    expect(
      sumValueSeries([
        [["2026-12-01", 10], ["2026-12-03", 20]],
        [["2026-12-02", 100]],
      ]),
    ).toEqual([
      ["2026-12-01", 110],
      ["2026-12-02", 110],
      ["2026-12-03", 120],
    ]);
  });
});

describe("dateRange", () => {
  it("spans months and includes both ends", () => {
    expect(dateRange("2026-02-27", "2026-03-02")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
  });
});
