// Budget categories are each household's own (lib/categories.ts, migration
// 021): read them through `useCategories()` on a page and `loadCategories()`
// in a route. The 16 that used to be hardcoded here are LEGACY_CATEGORIES.

import { LEGACY_CATEGORY_ALIASES } from "./categories";

/** Old sheet/category names → current names (budget migration). */
export const LEGACY_EXPENSE_CATEGORY_ALIASES: Record<string, string> = LEGACY_CATEGORY_ALIASES;

/** Map legacy sheet "Expense Type" values to current category names for totals and filters. */
export function normalizeExpenseCategoryType(expenseType: string): string {
  return LEGACY_EXPENSE_CATEGORY_ALIASES[expenseType] ?? expenseType;
}

export const ASSET_CATEGORIES = ["Real Estate", "Vehicle", "Personal"] as const;

export const LIABILITY_CATEGORIES = ["Credit Card", "Loan", "Mortgage"] as const;
