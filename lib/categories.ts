/**
 * Each household's budget categories (migration 021) — PURE. Shared by the
 * routes, the email pipeline, the dashboard and Net Worth.
 *
 * A category's NAME is still the stored key everywhere it always was
 * (transactions.category, split lines, merchant rules, the budget JSON,
 * Reconcile's merchant memory). `budget_categories` only says which names a
 * household has and how each behaves; a rename rewrites the stored names
 * (lib/categoriesDb.ts), so nothing here keys on an id.
 *
 * "Income" is not a category: it is a kind of row, fixed, and can't be made,
 * renamed or deleted.
 */

export const INCOME = "Income";

export type CashFlowRole = "spending" | "investing" | "none";

export type BudgetCategory = {
  id: string;
  name: string;
  color: string;
  sortOrder: number;
  archived: boolean;
  /**
   * The month it was archived in ("2026-12", the household's timezone), or
   * null. Months before it still show it as they always did; from it on it
   * is gone from pickers and budgets, and shows only where it has spending.
   */
  archivedMonth: string | null;
  /** A final amount may be a tip above the card's swipe amount (Eating Out). */
  tips: boolean;
  /** A pump's pre-authorization is replaced by the real fill-up (Gas). */
  gasHolds: boolean;
  /** Net Worth's cash flow: spending, investing (Investments), or neither (Tithing). */
  cashFlow: CashFlowRole;
};

/** The fields a seed or a new category starts from. */
export type CategorySeed = {
  name: string;
  color: string;
  tips?: boolean;
  gasHolds?: boolean;
  cashFlow?: CashFlowRole;
  archived?: boolean;
};

/** The colors offered for a category: the original 16, then more. */
export const CATEGORY_PALETTE = [
  "#F9B43B", // orange
  "#50C878", // green
  "#9D59D5", // purple
  "#FF5C5C", // red
  "#3BDBB4", // teal
  "#ff8000", // dark orange
  "#00ACC1", // cyan
  "#c1e998", // light green
  "#c0aedc", // lavender
  "#ffdb99", // peach
  "#ffffcc", // light yellow
  "#4EA8FF", // blue
  "#E91E63", // pink
  "#663399", // deep purple
  "#A1887F", // warm gray-brown
  "#6C7BE0", // indigo
  "#FFD54F", // amber
  "#26A69A", // dark teal
  "#F48FB1", // light pink
  "#8D6E63", // brown
  "#90A4AE", // blue gray
  "#AED581", // lime
  "#BA68C8", // orchid
  "#FF8A65", // coral
] as const;

/** A name with spending but no category behind it (an old row, a Shortcut name). */
export const UNKNOWN_CATEGORY_COLOR = "#888888";

/**
 * The 16 categories Stash had before households could edit them, in their
 * colors and in the Budget table's order (alphabetical). Every household that
 * already had data starts with these, so its budget looks exactly as it did.
 */
export const LEGACY_CATEGORIES: readonly CategorySeed[] = [
  { name: "Clothing", color: "#F9B43B" },
  { name: "Dates", color: "#50C878", tips: true },
  { name: "Donation", color: "#9D59D5" },
  { name: "Eating Out", color: "#FF5C5C", tips: true },
  { name: "Education", color: "#3BDBB4" },
  { name: "Entertainment", color: "#ff8000" },
  { name: "Gas", color: "#00ACC1", gasHolds: true },
  { name: "Gifts", color: "#E91E63" },
  { name: "Groceries", color: "#c1e998" },
  { name: "Investments", color: "#4EA8FF", cashFlow: "investing" },
  { name: "Misc.", color: "#c0aedc" },
  { name: "Personal Care", color: "#663399" },
  { name: "Rent", color: "#ffdb99" },
  { name: "Subscriptions", color: "#A1887F" },
  { name: "Tithing", color: "#ffffcc", cashFlow: "none" },
  { name: "Travel", color: "#6C7BE0" },
];

/** Where a brand-new household starts: short and generic, all editable. */
export const STARTER_CATEGORIES: readonly CategorySeed[] = [
  { name: "Groceries", color: "#c1e998" },
  { name: "Eating Out", color: "#FF5C5C", tips: true },
  { name: "Gas", color: "#00ACC1", gasHolds: true },
  { name: "Rent", color: "#ffdb99" },
  { name: "Utilities", color: "#4EA8FF" },
  { name: "Shopping", color: "#E91E63" },
  { name: "Subscriptions", color: "#A1887F" },
  { name: "Entertainment", color: "#ff8000" },
  { name: "Travel", color: "#6C7BE0" },
  { name: "Misc.", color: "#c0aedc" },
];

/** The 16 names, for pure code given no household list (tests, older callers). */
export const LEGACY_CATEGORY_NAMES: readonly string[] = LEGACY_CATEGORIES.map((c) => c.name);

export const MAX_CATEGORY_NAME = 40;
export const MAX_CATEGORIES = 60;

/** Labels a category may not take: Income is a kind, and the ring's own line. */
const RESERVED_NAMES = [INCOME, "Awaiting category", "Other"];

/** Old names → current (Beauty became Personal Care before 2026). */
export const LEGACY_CATEGORY_ALIASES: Record<string, string> = { Beauty: "Personal Care" };

export function normalizeCategoryName(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
}

export function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Why `name` can't be used (for a new category, or a rename of `selfId`), or null. */
export function categoryNameError(
  name: string,
  existing: ReadonlyArray<Pick<BudgetCategory, "id" | "name">>,
  selfId?: string,
): string | null {
  if (!name) return "Give the category a name";
  if (name.length > MAX_CATEGORY_NAME) return `Keep it under ${MAX_CATEGORY_NAME} characters`;
  if (RESERVED_NAMES.some((r) => sameName(r, name))) return `"${name}" is reserved — pick another name`;
  const clash = existing.find((c) => c.id !== selfId && sameName(c.name, name));
  if (clash) {
    return clash.name === name
      ? `You already have ${clash.name}`
      : `You already have ${clash.name} — names can't differ only by capitals`;
  }
  return null;
}

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function isCashFlowRole(value: unknown): value is CashFlowRole {
  return value === "spending" || value === "investing" || value === "none";
}

/** The first palette color no category uses, else the palette round again. */
export function nextCategoryColor(existing: ReadonlyArray<Pick<BudgetCategory, "color">>): string {
  const used = new Set(existing.map((c) => c.color.toLowerCase()));
  return CATEGORY_PALETTE.find((c) => !used.has(c.toLowerCase())) ?? CATEGORY_PALETTE[existing.length % CATEGORY_PALETTE.length];
}

/** What pickers offer and new entries may use: not archived, in the household's order. */
export function activeCategories<T extends Pick<BudgetCategory, "archived">>(cats: readonly T[]): T[] {
  return cats.filter((c) => !c.archived);
}

export function activeCategoryNames(cats: ReadonlyArray<Pick<BudgetCategory, "name" | "archived">>): string[] {
  return activeCategories(cats).map((c) => c.name);
}

/**
 * Does `month` ("2026-03") still count this category? Active ones always do;
 * an archived one only in the months before it was archived, so archiving
 * never changes what a past month showed.
 */
export function categoryInMonth(
  cat: { archivedMonth?: string | null; archived?: boolean },
  month: string,
): boolean {
  if (!cat.archived && !cat.archivedMonth) return true;
  return cat.archivedMonth != null && month < cat.archivedMonth;
}

/**
 * The categories a period's budget lists, in the household's order: every one
 * it counts (`budgeted`, the keys of `resolveBudget`) and every other with
 * spending in it — archived since, or a name with no category, last. Empty
 * until the list has loaded, so a page never draws every name as unknown.
 */
export function spendingCategories(
  cats: ReadonlyArray<Pick<BudgetCategory, "name">>,
  budgeted: readonly string[],
  spentIn: readonly string[],
): string[] {
  if (cats.length === 0) return [];
  const shown = new Set([...budgeted, ...spentIn]);
  const known = cats.map((c) => c.name).filter((n) => shown.has(n));
  return [...known, ...[...shown].filter((n) => !known.includes(n))];
}

/** Name → color; a name with no category behind it is gray. */
export function categoryColorMap(cats: ReadonlyArray<Pick<BudgetCategory, "name" | "color">>): Record<string, string> {
  return Object.fromEntries(cats.map((c) => [c.name, c.color]));
}

/**
 * The email-sync heuristics' category lists (lib/email/config.ts). Archived
 * categories count too: an older gas row is still a gas hold.
 */
export function emailCategoryConfig(
  cats: ReadonlyArray<Pick<BudgetCategory, "name" | "tips" | "gasHolds">>,
): { tipCategories: string[]; gasCategories: string[] } {
  return {
    tipCategories: cats.filter((c) => c.tips).map((c) => c.name),
    gasCategories: cats.filter((c) => c.gasHolds).map((c) => c.name),
  };
}

/** Name (lower-cased) → its cash-flow role. A name not listed is spending. */
export function cashFlowRoles(
  cats: ReadonlyArray<Pick<BudgetCategory, "name" | "cashFlow">>,
): Record<string, CashFlowRole> {
  return Object.fromEntries(cats.map((c) => [c.name.trim().toLowerCase(), c.cashFlow]));
}

/** The old 16's roles, for a caller with no household list yet. */
export const LEGACY_CASH_FLOW_ROLES: Record<string, CashFlowRole> = cashFlowRoles(
  LEGACY_CATEGORIES.map((c) => ({ name: c.name, cashFlow: c.cashFlow ?? "spending" })),
);

/**
 * The categories a household is created with. One that already has data
 * (transactions, a budget or merchant rules) gets the old 16 — its budget must
 * look exactly as it did — plus, archived, every other name its rows use, so
 * nothing it filed is left without a category. A new one gets the short
 * starter set.
 */
export function seedCategories(hasData: boolean, usedNames: readonly string[]): CategorySeed[] {
  if (!hasData) return STARTER_CATEGORIES.map((c) => ({ ...c }));
  const seeds: CategorySeed[] = LEGACY_CATEGORIES.map((c) => ({ ...c }));
  const taken = (name: string) => seeds.some((s) => sameName(s.name, name));
  for (const raw of usedNames) {
    const name = normalizeCategoryName(LEGACY_CATEGORY_ALIASES[raw] ?? raw);
    if (!name || name.length > MAX_CATEGORY_NAME || taken(name)) continue;
    if (RESERVED_NAMES.some((r) => sameName(r, name))) continue;
    seeds.push({ name, color: nextCategoryColor(seeds), archived: true });
  }
  return seeds;
}
