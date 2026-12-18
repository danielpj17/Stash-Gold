import { describe, expect, it } from "vitest";
import { categoryShares, expandSplits, isSplit, parseSplits } from "./splits";

describe("parseSplits", () => {
  const opts = { total: 50, mainCategory: "Groceries" };

  it("treats a missing value as 'not sent'", () => {
    expect(parseSplits(undefined, opts)).toEqual({ splits: null });
    expect(parseSplits(null, opts)).toEqual({ splits: null });
  });

  it("accepts an empty list as 'no split'", () => {
    expect(parseSplits([], opts)).toEqual({ splits: [] });
  });

  it("keeps valid lines, rounded to cents", () => {
    expect(parseSplits([{ category: "Personal Care", amount: 20.004 }], opts)).toEqual({
      splits: [{ category: "Personal Care", amount: 20 }],
    });
  });

  it("merges repeated categories and folds the main category into the rest", () => {
    expect(
      parseSplits(
        [
          { category: "Personal Care", amount: 5 },
          { category: "Groceries", amount: 10 },
          { category: "Personal Care", amount: 7.5 },
        ],
        opts,
      ),
    ).toEqual({ splits: [{ category: "Personal Care", amount: 12.5 }] });
  });

  it("refuses Income, unknown categories and bad amounts", () => {
    expect(parseSplits([{ category: "Income", amount: 5 }], opts)).toHaveProperty("error");
    expect(parseSplits([{ category: "Household", amount: 5 }], opts)).toHaveProperty("error");
    expect(parseSplits([{ category: "Gifts", amount: 0 }], opts)).toHaveProperty("error");
    expect(parseSplits([{ category: "Gifts", amount: "abc" }], opts)).toHaveProperty("error");
    expect(parseSplits("Gifts", opts)).toHaveProperty("error");
  });

  it("must leave something for the main category", () => {
    expect(parseSplits([{ category: "Gifts", amount: 50 }], opts)).toHaveProperty("error");
    expect(parseSplits([{ category: "Gifts", amount: 49.99 }], opts)).toEqual({
      splits: [{ category: "Gifts", amount: 49.99 }],
    });
  });

  it("refuses a split of an income or an uncategorized row", () => {
    expect(parseSplits([{ category: "Gifts", amount: 5 }], { total: 50, mainCategory: "Income" })).toHaveProperty("error");
    expect(parseSplits([{ category: "Gifts", amount: 5 }], { total: 50, mainCategory: "" })).toHaveProperty("error");
    // Clearing a split is always fine.
    expect(parseSplits([], { total: 50, mainCategory: "Income" })).toEqual({ splits: [] });
  });

  it("caps the number of lines", () => {
    const lines = Array.from({ length: 11 }, () => ({ category: "Gifts", amount: 1 }));
    expect(parseSplits(lines, { total: 500, mainCategory: "Groceries" })).toHaveProperty("error");
  });
});

describe("categoryShares", () => {
  it("counts an unsplit row whole", () => {
    expect(categoryShares({ expenseType: "Gas", amount: 40 })).toEqual([{ category: "Gas", amount: 40 }]);
    expect(categoryShares({ expenseType: "Gas", amount: 40, splits: [] })).toEqual([{ category: "Gas", amount: 40 }]);
  });

  it("gives the main category the rest", () => {
    expect(
      categoryShares({ expenseType: "Groceries", amount: 50, splits: [{ category: "Personal Care", amount: 20 }] }),
    ).toEqual([
      { category: "Groceries", amount: 30 },
      { category: "Personal Care", amount: 20 },
    ]);
  });

  it("lets a later tip land in the main category", () => {
    expect(
      categoryShares({ expenseType: "Eating Out", amount: 60, splits: [{ category: "Dates", amount: 25 }] }),
    ).toEqual([
      { category: "Eating Out", amount: 35 },
      { category: "Dates", amount: 25 },
    ]);
  });

  it("scales the lines down when the amount drops below them, cents exact", () => {
    const shares = categoryShares({
      expenseType: "Groceries",
      amount: 10,
      splits: [
        { category: "Gifts", amount: 10 },
        { category: "Clothing", amount: 5 },
      ],
    });
    expect(shares.map((s) => s.category)).toEqual(["Gifts", "Clothing"]);
    expect(Math.round(shares.reduce((s, x) => s + x.amount, 0) * 100)).toBe(1000);
    expect(shares[0].amount).toBeCloseTo(6.67);
    expect(shares[1].amount).toBeCloseTo(3.33);
  });

  it("ignores stored lines on an income or a row with no category", () => {
    const splits = [{ category: "Gifts", amount: 5 }];
    expect(categoryShares({ expenseType: "Income", amount: 50, splits })).toEqual([{ category: "Income", amount: 50 }]);
    expect(categoryShares({ expenseType: "", amount: 50, splits })).toEqual([{ category: "", amount: 50 }]);
  });

  it("avoids float drift", () => {
    const shares = categoryShares({ expenseType: "Groceries", amount: 0.3, splits: [{ category: "Gifts", amount: 0.1 }] });
    expect(shares).toEqual([
      { category: "Groceries", amount: 0.2 },
      { category: "Gifts", amount: 0.1 },
    ]);
  });
});

describe("expandSplits", () => {
  it("passes unsplit rows through as the same objects", () => {
    const row = { expenseType: "Gas", amount: 40, rowId: "a" };
    expect(expandSplits([row])[0]).toBe(row);
  });

  it("turns a split row into one row per category, keeping the whole in splitOf", () => {
    const rows = expandSplits([
      { expenseType: "Groceries", amount: 50, rowId: "a", splits: [{ category: "Personal Care", amount: 20 }] },
    ]);
    expect(rows).toEqual([
      expect.objectContaining({ rowId: "a", expenseType: "Groceries", amount: 30, splitOf: 50 }),
      expect.objectContaining({ rowId: "a", expenseType: "Personal Care", amount: 20, splitOf: 50 }),
    ]);
  });

  it("keeps the total the same", () => {
    const rows = [
      { expenseType: "Groceries", amount: 50, splits: [{ category: "Gifts", amount: 20 }] },
      { expenseType: "Gas", amount: 40 },
      { expenseType: "Income", amount: 100, splits: [{ category: "Gifts", amount: 20 }] },
    ];
    const sum = (rs: Array<{ amount: number }>) => rs.reduce((s, r) => s + r.amount, 0);
    expect(sum(expandSplits(rows))).toBe(sum(rows));
  });

  it("isSplit says whether a row is split now", () => {
    expect(isSplit({ expenseType: "Groceries", amount: 50, splits: [{ category: "Gifts", amount: 20 }] })).toBe(true);
    expect(isSplit({ expenseType: "Income", amount: 50, splits: [{ category: "Gifts", amount: 20 }] })).toBe(false);
  });
});
