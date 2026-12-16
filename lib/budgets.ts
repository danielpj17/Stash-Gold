import type { MonthlyBudgets } from "@/lib/budgetCategoryMigration";
import { EXPENSE_CATEGORIES } from "@/lib/constants";
import { isFullYear, isMonth, monthNumber, monthOf, yearOf } from "@/lib/period";

/**
 * Monthly budgets across years — PURE.
 *
 * `budget_store.data` began with no year: "1".."12". Those keys ARE 2026, for
 * good; every other year is keyed "2027-01". Nothing was rewritten to add the
 * years, so there is no migration to undo, and code from before them still
 * reads 2026 correctly. Each month has exactly one key (`budgetKey`).
 */
const UNKEYED_YEAR = 2026;

type MonthBudget = Record<string, number>;

/** Where a month ("2026-03") is stored ("3"). */
export function budgetKey(month: string): string {
  return yearOf(month) === UNKEYED_YEAR ? String(monthNumber(month)) : month;
}

/** The month a stored key holds, or null for a key that isn't one. */
export function monthOfBudgetKey(key: string): string | null {
  if (/^([1-9]|1[0-2])$/.test(key)) return monthOf(UNKEYED_YEAR, Number(key));
  return isMonth(key) && yearOf(key) !== UNKEYED_YEAR ? key : null;
}

/** Every category, 0 where `saved` has none. */
function filled(saved?: MonthBudget): MonthBudget {
  return Object.fromEntries(EXPENSE_CATEGORIES.map((cat) => [cat, saved?.[cat] ?? 0]));
}

function budgetForMonth(month: string, store: MonthlyBudgets): MonthBudget {
  const saved = Object.entries(store)
    .filter(([, budget]) => budget !== null && typeof budget === "object")
    .map(([key, budget]) => ({ month: monthOfBudgetKey(key), budget }))
    .filter((s): s is { month: string; budget: MonthBudget } => s.month !== null)
    .sort((a, b) => a.month.localeCompare(b.month));

  // Its own, else the last one before it, whatever the year.
  const carried = saved.filter((s) => s.month <= month).at(-1);
  if (carried) return filled(carried.budget);

  // 2026 only: before there were years, a month with nothing earlier wrapped
  // round to December and walked back. Kept so 2026 reads as it always has.
  if (yearOf(month) === UNKEYED_YEAR) {
    return filled(saved.filter((s) => yearOf(s.month) === UNKEYED_YEAR).at(-1)?.budget);
  }
  return filled();
}

/**
 * What a month or a Full Year shows as budgeted.
 *
 * A Full Year is the sum of what its twelve months show, carried-forward and
 * future ones included, less the months before `firstMonth` (the first
 * transaction): nothing could be spent against those.
 */
export function resolveBudget(
  period: string,
  store: MonthlyBudgets | null,
  firstMonth: string | null = null,
): MonthBudget {
  if (!store || typeof store !== "object") return filled();
  if (!isFullYear(period)) return budgetForMonth(period, store);

  const total = filled();
  for (let m = 1; m <= 12; m += 1) {
    const month = monthOf(yearOf(period), m);
    if (firstMonth && month < firstMonth) continue;
    const budget = budgetForMonth(month, store);
    for (const cat of EXPENSE_CATEGORIES) total[cat] += budget[cat];
  }
  return total;
}

/** The body of PATCH /api/budget. */
export type BudgetSave = {
  month: string;
  budget: MonthBudget;
  /** Saved only if that month has no budget of its own yet. */
  pin?: { month: string; budget: MonthBudget };
};

/**
 * One category changed in one month. The month starts from what it shows, so
 * carried-forward categories aren't saved as zeros.
 *
 * Editing a past year would also move the next January while that still
 * carries forward. So the save pins that January at what it shows now. Until
 * the year is over January is meant to follow, and nothing is pinned.
 */
export function buildBudgetSave(
  store: MonthlyBudgets,
  month: string,
  category: string,
  amount: number,
  thisMonth: string,
): BudgetSave {
  const save: BudgetSave = { month, budget: { ...budgetForMonth(month, store), [category]: amount } };
  const january = monthOf(yearOf(month) + 1, 1);
  if (yearOf(month) < yearOf(thisMonth) && !store[budgetKey(january)]) {
    save.pin = { month: january, budget: budgetForMonth(january, store) };
  }
  return save;
}

function parseMonthBudget(raw: unknown): { month: string; budget: MonthBudget } | null {
  if (raw === null || typeof raw !== "object") return null;
  const { month, budget } = raw as { month?: unknown; budget?: unknown };
  if (typeof month !== "string" || !isMonth(month)) return null;
  if (budget === null || typeof budget !== "object" || Array.isArray(budget)) return null;
  const entries = Object.entries(budget);
  if (entries.length === 0 || !entries.every(([, n]) => typeof n === "number" && Number.isFinite(n))) return null;
  return { month, budget: Object.fromEntries(entries) };
}

/** A request body as a BudgetSave, or null when any of it isn't one. */
export function parseBudgetSave(raw: unknown): BudgetSave | null {
  const edit = parseMonthBudget(raw);
  if (!edit) return null;
  const rawPin = (raw as { pin?: unknown }).pin;
  if (rawPin === undefined) return edit;
  const pin = parseMonthBudget(rawPin);
  return pin ? { ...edit, pin } : null;
}
