/**
 * Splitting one purchase across categories (a Target run: Groceries $30 +
 * Personal Care $20). PURE: shared by the routes, the dashboard and Net Worth.
 *
 * A split never touches the transaction itself. The row keeps its one amount,
 * so everything that matches money (alert dedupe, follow-up alerts, the bank
 * feed, Reconcile, balances) sees exactly what it always did. The split lines
 * (`transaction_splits`, migration 020) only carve pieces out of it for the
 * budget, and the row's own `category` keeps the REST — whatever the lines
 * leave. A tip or posted amount that changes the total therefore lands in the
 * main category with no code of its own.
 *
 * Only an expense splits. Income, transfers and a row with no category yet
 * count whole, whatever lines are stored.
 */

import { INCOME, LEGACY_CATEGORY_NAMES } from "./categories";

export type CategorySplit = { category: string; amount: number };

/** More lines than this is a receipt, not a split. */
export const MAX_SPLIT_LINES = 10;

const toCents = (n: number) => Math.round(n * 100);
const fmt = (cents: number) =>
  "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * The categories a split line may use: the household's active expense
 * categories (passed by the routes), never Income. Given no list, the 16
 * Stash always had (tests).
 */
export function isSplitCategory(category: string, categories: readonly string[] = LEGACY_CATEGORY_NAMES): boolean {
  return category !== INCOME && categories.includes(category);
}

/**
 * Can a row's lines count, as the budget reads it? Its main category must be
 * an expense one. Read-side only: what a row may be split INTO was checked
 * when it was saved, against the household's list at the time.
 */
function splittableMain(category: string): boolean {
  return category.trim() !== "" && category !== INCOME;
}

/**
 * Validates split lines sent by a client and puts them in stored form.
 *
 * - `undefined` / `null` means "not sent" (`{ splits: null }`): leave what's stored.
 * - Lines in the main category fold into the rest; repeated categories merge.
 * - The lines must leave something for the main category: a split that takes
 *   the whole amount is just a different category.
 */
export function parseSplits(
  raw: unknown,
  opts: { total: number; mainCategory: string; categories?: readonly string[] },
): { splits: CategorySplit[] | null } | { error: string } {
  const allowed = (c: string) => isSplitCategory(c, opts.categories);
  if (raw === undefined || raw === null) return { splits: null };
  if (!Array.isArray(raw)) return { error: "splits must be a list" };
  if (raw.length > MAX_SPLIT_LINES) return { error: `A purchase can be split ${MAX_SPLIT_LINES} ways at most` };

  const byCategory = new Map<string, number>();
  for (const line of raw) {
    const rec = line !== null && typeof line === "object" ? (line as Record<string, unknown>) : {};
    const category = typeof rec.category === "string" ? rec.category.trim() : "";
    if (!allowed(category)) return { error: "Pick a category for each split line" };
    const n = Number(rec.amount);
    if (!Number.isFinite(n) || n <= 0 || n >= 1e9) {
      return { error: `Enter an amount for ${category}` };
    }
    if (category === opts.mainCategory) continue;
    byCategory.set(category, (byCategory.get(category) ?? 0) + toCents(n));
  }

  if (byCategory.size > 0 && !allowed(opts.mainCategory)) {
    return { error: "Only a purchase can be split, and it needs a main category" };
  }
  const linesCents = [...byCategory.values()].reduce((s, c) => s + c, 0);
  const totalCents = toCents(opts.total);
  if (byCategory.size > 0 && linesCents >= totalCents) {
    return {
      error: `The split adds up to ${fmt(linesCents)}, which leaves nothing of the ${fmt(totalCents)} for ${opts.mainCategory}`,
    };
  }
  return {
    splits: [...byCategory.entries()].map(([category, cents]) => ({ category, amount: cents / 100 })),
  };
}

type SplittableRow = { expenseType: string; amount: number; splits?: CategorySplit[] };

/**
 * What a row adds to each category, main category first.
 *
 * Normally the lines as stored, plus the rest in the row's category. If the
 * amount has since dropped to or below the lines (a smaller posted amount),
 * the lines are scaled down to fit and the main category gets nothing, so the
 * pieces always add up to exactly the row's amount.
 */
export function categoryShares(row: SplittableRow): CategorySplit[] {
  const main = row.expenseType;
  const lines = (row.splits ?? []).filter((s) => s.category !== main && s.amount > 0);
  if (lines.length === 0 || !splittableMain(main)) return [{ category: main, amount: row.amount }];

  const totalCents = toCents(row.amount);
  const lineCents = lines.map((s) => toCents(s.amount));
  const linesTotal = lineCents.reduce((s, c) => s + c, 0);

  if (linesTotal < totalCents) {
    return [
      { category: main, amount: (totalCents - linesTotal) / 100 },
      ...lines.map((s, i) => ({ category: s.category, amount: lineCents[i] / 100 })),
    ];
  }

  // Scale to fit, largest remainder first, so the cents still add up exactly.
  const exact = lineCents.map((c) => (c * totalCents) / linesTotal);
  const scaled = exact.map(Math.floor);
  let short = totalCents - scaled.reduce((s, c) => s + c, 0);
  const order = exact.map((e, i) => ({ i, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (short <= 0) break;
    scaled[i] += 1;
    short -= 1;
  }
  return lines
    .map((s, i) => ({ category: s.category, amount: scaled[i] / 100 }))
    .filter((s) => s.amount > 0);
}

/** True when the row is split across more than one category right now. */
export function isSplit(row: SplittableRow): boolean {
  return categoryShares(row).length > 1;
}

/**
 * The rows as the budget counts them: a split row becomes one copy per
 * category, each with its share as `amount` and the whole in `splitOf`.
 * Everything else passes through as the same object. For category totals
 * only; anything that moves money (balances, Reconcile) keeps the real rows.
 */
export function expandSplits<T extends SplittableRow>(rows: readonly T[]): Array<T & { splitOf?: number }> {
  const out: Array<T & { splitOf?: number }> = [];
  for (const row of rows) {
    if (!row.splits || row.splits.length === 0) {
      out.push(row);
      continue;
    }
    const shares = categoryShares(row);
    if (shares.length === 1 && shares[0].category === row.expenseType) {
      out.push(row);
      continue;
    }
    for (const share of shares) {
      out.push({ ...row, expenseType: share.category, amount: share.amount, splitOf: row.amount });
    }
  }
  return out;
}
