import { describe, expect, it } from "vitest";
import { resolveBudget, buildBudgetSave } from "@/lib/budgets";
import { undoBudgetPatch } from "@/lib/categoriesDb";
import {
  LEGACY_CATEGORY_NAMES,
  MAX_CATEGORY_NAME,
  activeCategoryNames,
  cashFlowRoles,
  categoryInMonth,
  categoryNameError,
  emailCategoryConfig,
  nextCategoryColor,
  seedCategories,
  spendingCategories,
} from "@/lib/categories";
import { categoryInUse, usageLines, type CategoryUsage } from "@/lib/categoryUsage";
import { decideCategory, type MerchantRule } from "@/lib/email/rules";
import { parseSplits } from "@/lib/splits";

const names = (seeds: Array<{ name: string }>) => seeds.map((s) => s.name);

describe("a household's first categories", () => {
  it("gives a household with data the 16 it always had, in the same order", () => {
    expect(names(seedCategories(true, ["Groceries", "Income"]))).toEqual([...LEGACY_CATEGORY_NAMES]);
  });

  it("keeps any other name its rows use, archived", () => {
    const seeds = seedCategories(true, ["Old Hobby", "groceries", "Beauty", "Other", " "]);
    expect(names(seeds).slice(16)).toEqual(["Old Hobby"]);
    expect(seeds[16].archived).toBe(true);
  });

  it("gives a new household the short generic set", () => {
    const seeds = seedCategories(false, []);
    expect(names(seeds)).toEqual([
      "Groceries", "Eating Out", "Gas", "Rent", "Utilities", "Shopping", "Subscriptions", "Entertainment", "Travel",
      "Misc.",
    ]);
    expect(seeds.some((s) => s.archived)).toBe(false);
  });

  it("keeps the tip and gas-hold rules as they were", () => {
    const config = (hasData: boolean) =>
      emailCategoryConfig(
        seedCategories(hasData, []).map((s) => ({ ...s, tips: !!s.tips, gasHolds: !!s.gasHolds })),
      );
    expect(config(true)).toEqual({ tipCategories: ["Dates", "Eating Out"], gasCategories: ["Gas"] });
    expect(config(false)).toEqual({ tipCategories: ["Eating Out"], gasCategories: ["Gas"] });
  });
});

describe("names and colors", () => {
  const existing = [{ id: "a", name: "Gas" }, { id: "b", name: "Pets" }];

  it("refuses blank, long, reserved and repeated names", () => {
    expect(categoryNameError("", existing)).toBeTruthy();
    expect(categoryNameError("x".repeat(MAX_CATEGORY_NAME + 1), existing)).toBeTruthy();
    expect(categoryNameError("income", existing)).toMatch(/reserved/);
    expect(categoryNameError("pets", existing)).toMatch(/already have Pets/);
    expect(categoryNameError("Beauty", existing)).toBeNull();
  });

  it("lets a category change only its own capitals", () => {
    expect(categoryNameError("GAS", existing, "a")).toBeNull();
    expect(categoryNameError("GAS", existing, "b")).toBeTruthy();
  });

  it("picks a color nothing uses yet", () => {
    const first = nextCategoryColor([]);
    expect(nextCategoryColor([{ color: first.toLowerCase() }])).not.toBe(first);
  });
});

describe("archiving", () => {
  const cats = [
    { name: "Rent", archived: false, archivedMonth: null },
    { name: "Gym", archived: true, archivedMonth: "2026-06" },
  ];
  const store = { "5": { Rent: 1000, Gym: 50 } };

  it("keeps the months before it and leaves the rest", () => {
    expect(categoryInMonth(cats[1], "2026-05")).toBe(true);
    expect(categoryInMonth(cats[1], "2026-06")).toBe(false);
    expect(activeCategoryNames(cats)).toEqual(["Rent"]);
    expect(resolveBudget("2026-05", store, null, cats)).toEqual({ Rent: 1000, Gym: 50 });
    expect(resolveBudget("2026-06", store, null, cats)).toEqual({ Rent: 1000 });
  });

  it("counts only its own months in a Full Year", () => {
    // January to April wrap round to May, as 2026 always has: 5 months of Gym.
    expect(resolveBudget("2026", store, null, cats).Gym).toBe(250);
  });

  it("still lists it in a later month that has spending in it", () => {
    expect(spendingCategories(cats, ["Rent"], ["Gym", "Mystery"])).toEqual(["Rent", "Gym", "Mystery"]);
    expect(spendingCategories([], ["Rent"], ["Gym"])).toEqual([]);
  });

  it("a budget saved from a list that lacks a name keeps that name's amount", () => {
    const save = buildBudgetSave(store, "2026-05", "Rent", 1100, "2026-05", [cats[0]]);
    expect(save.budget).toEqual({ Rent: 1100, Gym: 50 });
  });
});

describe("a household's own names in the other rules", () => {
  const mine = ["Food", "Pets"];
  const rule = (r: Partial<MerchantRule>) =>
    ({ mode: "ask_all", category: null, shortlist: [], defaultCategory: null, ...r }) as MerchantRule;

  it("follows a merchant rule only into a category the household has", () => {
    expect(decideCategory(rule({ mode: "auto", category: "Pets" }), "x", { categories: mine }).category).toBe("Pets");
    const gone = decideCategory(rule({ mode: "auto", category: "Groceries" }), "x", { categories: mine });
    expect(gone.reviewStatus).toBe("needs_review");
    expect(gone.category).toBeNull();
  });

  it("drops names it doesn't have from a shortlist, and asks from all when none are left", () => {
    const some = rule({ mode: "ask_shortlist", shortlist: ["Pets", "Groceries"] });
    expect(decideCategory(some, "x", { categories: mine }).choices).toEqual(["Pets"]);
    const none = rule({ mode: "ask_shortlist", shortlist: ["Groceries"] });
    expect(decideCategory(none, "x", { categories: mine }).choices).toBe("all");
  });

  it("splits only into its own categories", () => {
    const into = (category: string) =>
      parseSplits([{ category, amount: 5 }], { total: 20, mainCategory: "Food", categories: mine });
    expect(into("Pets")).toEqual({ splits: [{ category: "Pets", amount: 5 }] });
    expect(into("Groceries")).toHaveProperty("error");
  });

  it("counts cash flow by each category's setting, whatever it's called", () => {
    expect(cashFlowRoles([{ name: "Roth IRA", cashFlow: "investing" }])).toEqual({ "roth ira": "investing" });
  });
});

describe("the delete preview", () => {
  const none: CategoryUsage = {
    transactions: { count: 0, total: 0, first: null, last: null },
    splitLines: 0,
    merchants: [],
    budget: { months: 0, thisMonth: 0 },
  };

  it("says nothing when nothing uses it, and needs no target for a budget alone", () => {
    expect(usageLines(none)).toEqual([]);
    const budgetOnly = { ...none, budget: { months: 1, thisMonth: 50 } };
    expect(categoryInUse(budgetOnly)).toBe(false);
    expect(usageLines(budgetOnly)).toEqual(["A budget set in 1 month ($50.00 this month)"]);
  });

  it("lists what is tied to it", () => {
    const m = (name: string) => ({ id: name, name, auto: true, shortlist: false, guess: false });
    const used: CategoryUsage = {
      transactions: { count: 53, total: 1347.79, first: "2026-06-02", last: "2026-12-18" },
      splitLines: 1,
      merchants: [m("A"), m("B"), m("C"), m("D")],
      budget: { months: 2, thisMonth: 0 },
    };
    expect(categoryInUse(used)).toBe(true);
    expect(usageLines(used)).toEqual([
      "53 transactions ($1,347.79, Jun 2026 – Dec 2026)",
      "1 piece of a split purchase",
      "4 merchant rules (A, B, C and 1 more)",
      "A budget set in 2 months",
    ]);
  });
});

describe("undoing a delete's budget move", () => {
  const before = { budget: { "12": { Dates: 50, Groceries: 400 } }, target: "Groceries" };

  it("puts both amounts back", () => {
    expect(undoBudgetPatch({ "12": { Groceries: 450, Rent: 9 } }, { ...before, addBudget: true })).toEqual({
      "12": { Groceries: 400, Dates: 50, Rent: 9 },
    });
  });

  it("keeps an edit made to the target since", () => {
    expect(undoBudgetPatch({ "12": { Groceries: 600 } }, { ...before, addBudget: true })["12"]).toEqual({
      Groceries: 550,
      Dates: 50,
    });
  });

  it("leaves the target alone when its budget wasn't added", () => {
    expect(undoBudgetPatch({ "12": { Groceries: 400 } }, { ...before, addBudget: false })["12"]).toEqual({
      Groceries: 400,
      Dates: 50,
    });
  });

  it("removes a target that had no budget before", () => {
    const s = { budget: { "12": { Dates: 50, "Food Out": null } }, target: "Food Out", addBudget: true };
    expect(undoBudgetPatch({ "12": { "Food Out": 50 } }, s)["12"]).toEqual({ Dates: 50 });
  });
});
