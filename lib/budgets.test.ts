import { describe, expect, it } from "vitest";
import { budgetKey, buildBudgetSave, monthOfBudgetKey, parseBudgetSave, resolveBudget } from "@/lib/budgets";
import type { MonthlyBudgets } from "@/lib/budgetCategoryMigration";
import { LEGACY_CATEGORY_NAMES } from "@/lib/categories";

const groceries = (period: string, store: MonthlyBudgets, first?: string) =>
  resolveBudget(period, store, first).Groceries;
const year = (y: number) => Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, "0")}`);

/** What PATCH /api/budget does: pin || stored || edit. */
function apply(store: MonthlyBudgets, save: ReturnType<typeof buildBudgetSave>): MonthlyBudgets {
  return {
    ...(save.pin ? { [budgetKey(save.pin.month)]: save.pin.budget } : {}),
    ...store,
    [budgetKey(save.month)]: save.budget,
  };
}

/** The resolver as it was before budgets had years, to hold 2026 to. */
function before(month: number, store: MonthlyBudgets): number {
  for (let i = 0, m = month; i < 12; i += 1, m = m === 1 ? 12 : m - 1) {
    if (store[String(m)]) return store[String(m)].Groceries ?? 0;
  }
  return 0;
}

const OLD: MonthlyBudgets = { "3": { Groceries: 400, Rent: 1000 }, "8": { Groceries: 500, Rent: 1000 } };

describe("storage keys", () => {
  it("reads 1..12 as 2026 and keeps 2026 there", () => {
    expect(monthOfBudgetKey("3")).toBe("2026-03");
    expect(monthOfBudgetKey("2027-01")).toBe("2027-01");
    expect(budgetKey("2026-12")).toBe("12");
    expect(budgetKey("2027-12")).toBe("2027-12");
  });

  it("ignores keys that aren't a month, and a second spelling of 2026", () => {
    for (const key of ["0", "13", "full", "2027", "2027-13", "2026-03"]) expect(monthOfBudgetKey(key)).toBeNull();
  });
});

describe("what a month shows", () => {
  it("shows every 2026 month exactly as before", () => {
    const stores = [OLD, { "1": { Groceries: 1 }, "12": { Groceries: 12 } }, { "12": { Groceries: 9 } }, {}];
    for (const store of stores as MonthlyBudgets[]) {
      year(2026).forEach((m, i) => expect(groceries(m, store)).toBe(before(i + 1, store)));
    }
  });

  it("carries December 2026 into January 2027 and on, into 2028", () => {
    const store = { ...OLD, "12": { Groceries: 650 } };
    expect(groceries("2027-01", store)).toBe(650);
    expect(groceries("2027-11", store)).toBe(650);
    expect(groceries("2028-02", store)).toBe(650);
  });

  it("never carries a later year back", () => {
    expect(groceries("2026-12", { "2027-01": { Groceries: 700 } })).toBe(0);
    // Only 2026 wraps round its own year.
    expect(groceries("2027-01", { "2027-06": { Groceries: 700 } })).toBe(0);
  });

  it("is all zeros with nothing loaded", () => {
    expect(resolveBudget("2027-01", null)).toEqual(Object.fromEntries(LEGACY_CATEGORY_NAMES.map((c) => [c, 0])));
  });
});

describe("Full Year", () => {
  it("is the sum of what its months show, carried ones included", () => {
    expect(groceries("2026", OLD)).toBe(500 * 2 + 400 * 5 + 500 * 5);
    expect(groceries("2027", OLD)).toBe(500 * 12);
    expect(groceries("2027", { ...OLD, "2027-07": { Groceries: 600 } })).toBe(500 * 6 + 600 * 6);
  });

  it("leaves out months before the first transaction, saved or not", () => {
    expect(groceries("2026", OLD, "2026-06")).toBe(400 * 2 + 500 * 5);
    expect(groceries("2027", OLD, "2026-06")).toBe(500 * 12);
    expect(groceries("2026", OLD, "2027-02")).toBe(0);
  });
});

describe("saving", () => {
  it("changes one category and keeps the carried-forward rest", () => {
    const save = buildBudgetSave(OLD, "2026-10", "Groceries", 550, "2026-12");
    expect(save.budget).toMatchObject({ Groceries: 550, Rent: 1000 });
    expect(save.pin).toBeUndefined();
  });

  it("leaves 2026 alone when 2027 is edited", () => {
    const after = apply(OLD, buildBudgetSave(OLD, "2027-01", "Groceries", 900, "2027-01"));
    expect(groceries("2027-01", after)).toBe(900);
    for (const m of year(2026)) expect(resolveBudget(m, after)).toEqual(resolveBudget(m, OLD));
    expect(after["3"]).toBe(OLD["3"]);
  });

  it("leaves 2027 alone when 2026 is edited after New Year", () => {
    const after = apply(OLD, buildBudgetSave(OLD, "2026-12", "Groceries", 50, "2027-01"));
    expect(groceries("2026-12", after)).toBe(50);
    for (const m of year(2027)) expect(resolveBudget(m, after)).toEqual(resolveBudget(m, OLD));
  });

  it("lets January follow December until the year is over", () => {
    const after = apply(OLD, buildBudgetSave(OLD, "2026-12", "Groceries", 650, "2026-12"));
    expect(groceries("2027-01", after)).toBe(650);
  });

  it("never replaces a January that has its own budget", () => {
    const store = { ...OLD, "2027-01": { Groceries: 700 } };
    const save = buildBudgetSave(store, "2026-12", "Groceries", 50, "2027-01");
    expect(save.pin).toBeUndefined();
    // Even from a page that hadn't seen it: what's stored wins over a pin.
    const stale = buildBudgetSave(OLD, "2026-12", "Groceries", 50, "2027-01");
    expect(groceries("2027-01", apply(store, stale))).toBe(700);
  });
});

describe("parseBudgetSave", () => {
  const good = { month: "2027-01", budget: { Groceries: 400 } };

  it("accepts a save, with or without a pin", () => {
    expect(parseBudgetSave(good)).toEqual(good);
    const pinned = { ...good, month: "2026-12", pin: good };
    expect(parseBudgetSave(pinned)).toEqual(pinned);
  });

  it("refuses anything else, the old whole-store body included", () => {
    const bad = [
      null,
      [],
      {},
      OLD,
      { ...good, month: "1" },
      { ...good, month: "2027" },
      { ...good, month: "2027-13" },
      { ...good, budget: {} },
      { ...good, budget: { Groceries: "400" } },
      { ...good, budget: { Groceries: null } },
      { ...good, pin: { month: "2028-01" } },
    ];
    for (const body of bad) expect(parseBudgetSave(body)).toBeNull();
  });
});
