import type { NetWorthBucket, NetWorthItem } from "@/lib/netWorth/items";

/** One color per bucket, from Stash's chart palette (lib/categories CATEGORY_PALETTE). */
export const BUCKET_COLORS: Record<NetWorthBucket, string> = {
  cash: "#50C878",
  investments: "#9D59D5",
  physical: "#F9B43B",
  liabilities: "#FF5C5C",
};

export const GOOD = "#50C878";
export const BAD = "#FF5C5C";

export function fmtWhole(n: number): string {
  const r = Math.round(n);
  return (r < 0 ? "-$" : "$") + Math.abs(r).toLocaleString("en-US");
}

export function fmtCents(n: number): string {
  const sign = n < -0.004 ? "-$" : "$";
  return sign + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtSignedWhole(n: number): string {
  const r = Math.round(n);
  return (r < 0 ? "-$" : "+$") + Math.abs(r).toLocaleString("en-US");
}

export function fmtPct(p: number): string {
  return `${p >= 0 ? "+" : ""}${p.toFixed(1)}%`;
}

/** "2026-03-03" → "Mar 3"; with the year when it isn't this one. */
export function shortDate(date: string, withYear = false): string {
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return date;
  const showYear = withYear || d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(showYear ? { year: "numeric" } : {}) });
}

/** "today", "yesterday", "3 days ago", "2 wks ago", "Mar 3". */
export function relativeDay(value: string, now = new Date()): string {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 35) {
    const weeks = Math.round(days / 7);
    return `${weeks} wk${weeks === 1 ? "" : "s"} ago`;
  }
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** The small line under an account: where its figure comes from and how old it is. */
export function updatedLine(item: NetWorthItem): { text: string; warn: boolean } {
  switch (item.source) {
    case "live":
      return { text: "Live prices", warn: false };
    case "bank":
      return { text: item.asOf ? `Updated ${relativeDay(item.asOf)}` : "From the bank", warn: item.stale };
    case "brokerage":
      return { text: item.asOf ? `Updated ${relativeDay(item.asOf)}` : "From the brokerage", warn: false };
    case "statement":
      return { text: item.asOf ? `Statements through ${shortDate(item.asOf)}` : "From statements", warn: false };
    case "entries":
      return { text: "From logged entries", warn: false };
    case "manual":
      return { text: item.asOf ? `Updated ${relativeDay(item.asOf)}` : "Entered by hand", warn: false };
  }
}
