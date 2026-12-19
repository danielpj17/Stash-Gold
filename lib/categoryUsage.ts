/**
 * What a category is tied to — PURE. Loaded by `categoryUsage` in
 * lib/categoriesDb.ts; shown by the delete and archive previews.
 */
export type CategoryUsage = {
  transactions: { count: number; total: number; first: string | null; last: string | null };
  splitLines: number;
  merchants: Array<{ id: string; name: string; auto: boolean; shortlist: boolean; guess: boolean }>;
  budget: { months: number; thisMonth: number };
};

/** Does deleting it need somewhere for things to go? A budget alone doesn't. */
export function categoryInUse(u: CategoryUsage): boolean {
  return u.transactions.count > 0 || u.splitLines > 0 || u.merchants.length > 0;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-09" → "Mar 2026". */
function monthYear(date: string): string {
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** "$1,347.79". */
export function usageMoney(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/** The preview's lines, only for what there is. */
export function usageLines(u: CategoryUsage): string[] {
  const lines: string[] = [];
  const { transactions: t, budget } = u;
  if (t.count > 0) {
    const from = t.first ? monthYear(t.first) : "";
    const to = t.last ? monthYear(t.last) : "";
    const when = from && to ? `, ${from === to ? from : `${from} – ${to}`}` : "";
    lines.push(`${count(t.count, "transaction", "transactions")} (${usageMoney(t.total)}${when})`);
  }
  if (u.splitLines > 0) lines.push(count(u.splitLines, "piece of a split purchase", "pieces of split purchases"));
  if (u.merchants.length > 0) {
    const names = u.merchants.slice(0, 3).map((m) => m.name).join(", ");
    const more = u.merchants.length > 3 ? ` and ${u.merchants.length - 3} more` : "";
    lines.push(`${count(u.merchants.length, "merchant rule", "merchant rules")} (${names}${more})`);
  }
  if (budget.months > 0) {
    const now = budget.thisMonth > 0 ? ` (${usageMoney(budget.thisMonth)} this month)` : "";
    lines.push(`A budget set in ${count(budget.months, "month", "months")}${now}`);
  }
  return lines;
}
