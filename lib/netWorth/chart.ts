/**
 * Net Worth Over Time on the page — PURE: which days a range shows, the
 * change since a date (the hero's YTD and MoM), the series each picker
 * choice draws, and thinning a long range to a drawable number of points.
 */
import { addDays, type NetWorthHistory } from "@/lib/netWorth/history";
import type { NetWorthBucket, NetWorthItem, NetWorthTotals } from "@/lib/netWorth/items";

export type RangeKey = "1M" | "3M" | "YTD" | "1Y" | "ALL";
export const RANGES: readonly RangeKey[] = ["1M", "3M", "YTD", "1Y", "ALL"];

/** The same calendar day `months` earlier (clamped to the month's end). */
export function monthsBefore(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) - months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/** The first day a range shows; null = everything. */
export function rangeStart(range: RangeKey, today: string): string | null {
  switch (range) {
    case "1M":
      return monthsBefore(today, 1);
    case "3M":
      return monthsBefore(today, 3);
    case "YTD":
      return `${today.slice(0, 4)}-01-01`;
    case "1Y":
      return monthsBefore(today, 12);
    default:
      return null;
  }
}

/** The day YTD is measured from: the last day of last year. */
export function ytdBaseline(today: string): string {
  return `${Number(today.slice(0, 4)) - 1}-12-31`;
}

/** The day MoM is measured from: the last day of last month. */
export function momBaseline(today: string): string {
  return addDays(`${today.slice(0, 7)}-01`, -1);
}

/**
 * Today's point as the page sees it (live prices), in place of the server's.
 * Items the server didn't know about yet are ignored; ones the page has lost
 * are left as the server said.
 */
export function withLiveToday(
  history: NetWorthHistory,
  items: Array<Pick<NetWorthItem, "key" | "value">>,
  totals: NetWorthTotals,
): NetWorthHistory {
  const n = history.dates.length;
  if (n === 0 || history.dates[n - 1] !== history.today) return history;
  const byKey = new Map(items.map((i) => [i.key, i.value]));
  const set = (arr: number[], v: number) => {
    const copy = arr.slice();
    copy[n - 1] = v;
    return copy;
  };
  return {
    ...history,
    totals: {
      netWorth: set(history.totals.netWorth, totals.netWorth),
      cash: set(history.totals.cash, totals.cash),
      investments: set(history.totals.investments, totals.investments),
      physical: set(history.totals.physical, totals.physical),
      liabilities: set(history.totals.liabilities, totals.liabilities),
    },
    items: history.items.map((s) => (byKey.has(s.key) ? { ...s, values: set(s.values, byKey.get(s.key)!) } : s)),
  };
}

export type Change = {
  change: number;
  /** Null when the starting value was 0 (or crossed zero: a percent would mislead). */
  pct: number | null;
  /** The day measured from. */
  from: string;
  /** False when history doesn't reach the baseline, so `from` is its first day instead. */
  exact: boolean;
};

/**
 * `current` against the series' value at the end of `baseline` (the last
 * day on or before it). Null with fewer than two days of history.
 */
export function changeSince(dates: string[], values: number[], baseline: string, current: number): Change | null {
  if (dates.length < 2) return null;
  let idx = -1;
  for (let i = 0; i < dates.length; i += 1) {
    if (dates[i] <= baseline) idx = i;
    else break;
  }
  const exact = idx !== -1;
  if (!exact) idx = 0;
  if (idx >= dates.length - 1) return null;
  const start = values[idx];
  const change = Math.round((current - start) * 100) / 100;
  const pct = start > 0 && current >= 0 ? (change / start) * 100 : start < 0 && current < 0 ? (change / -start) * 100 : null;
  return { change, pct, from: dates[idx], exact };
}

/** What the chart's picker can show: net worth, every bucket, one bucket's total, one item. */
export type ChartMode = "netWorth" | "all" | `bucket:${NetWorthBucket}` | `item:${string}`;

export type ChartSeriesKey = "value" | NetWorthBucket;

export type ChartPoint = { date: string; recorded: boolean } & Partial<Record<ChartSeriesKey, number>>;

/**
 * The points one picker choice draws, from `start` on. Net worth, a bucket's
 * total and one item are one series (`value`); "All Accounts" is one per
 * bucket. Liabilities, as a bucket or an item, are drawn as what's owed.
 * Excluding physical assets takes them out of net worth and out of "All
 * Accounts".
 */
export function chartPoints(
  history: NetWorthHistory,
  mode: ChartMode,
  opts: { start: string | null; excludePhysical: boolean },
): ChartPoint[] {
  const { dates, recorded, totals } = history;
  const item = mode.startsWith("item:") ? history.items.find((s) => `item:${s.key}` === mode) : undefined;
  const bucket = mode.startsWith("bucket:") ? (mode.slice("bucket:".length) as NetWorthBucket) : undefined;
  const out: ChartPoint[] = [];
  for (let i = 0; i < dates.length; i += 1) {
    if (opts.start && dates[i] < opts.start) continue;
    const point: ChartPoint = { date: dates[i], recorded: recorded[i] };
    if (mode === "netWorth") {
      point.value = totals.netWorth[i] - (opts.excludePhysical ? totals.physical[i] : 0);
    } else if (bucket && totals[bucket]) {
      // Totals already hold liabilities as what's owed.
      point.value = totals[bucket][i];
    } else if (mode === "all") {
      point.cash = totals.cash[i];
      point.investments = totals.investments[i];
      if (!opts.excludePhysical) point.physical = totals.physical[i];
      point.liabilities = totals.liabilities[i];
    } else if (item) {
      point.value = item.bucket === "liabilities" ? -item.values[i] : item.values[i];
    }
    out.push(point);
  }
  return out;
}

/** At most `max` points, evenly spaced, always keeping the first and the last. */
export function thinPoints<T>(points: T[], max = 200): T[] {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  const out: T[] = [];
  for (let k = 0; k < max; k += 1) out.push(points[Math.round(k * step)]);
  return out;
}

/**
 * X-axis ticks for a range longer than two months: the first point of each
 * month, every k-th of them so at most `max` show. Undefined for shorter
 * ranges (the chart spaces day ticks itself).
 */
export function monthTicks(dates: string[], max = 7): string[] | undefined {
  if (dates.length < 2) return undefined;
  const span = (Date.parse(dates[dates.length - 1]) - Date.parse(dates[0])) / 86_400_000;
  if (span <= 62) return undefined;
  const firsts: string[] = [];
  for (let i = 0; i < dates.length; i += 1) {
    if (i === 0 || dates[i].slice(0, 7) !== dates[i - 1].slice(0, 7)) firsts.push(dates[i]);
  }
  const step = Math.ceil(firsts.length / max);
  return firsts.filter((_, i) => i % step === 0);
}
