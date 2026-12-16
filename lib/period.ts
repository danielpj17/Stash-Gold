/**
 * The selected month or year — PURE.
 *
 * A period is one string: "2027-01" is a month, "2027" is that Full Year. A
 * transaction's local day ("2027-01-31") starts with the period it belongs to,
 * which is the whole matching rule, and nothing here names a year.
 *
 * Years are never worked out in UTC: a Dec 31 evening purchase is already
 * Jan 1 there. Rows use the day the server derived in the household's
 * timezone; "now" is the device's own clock.
 */

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export const MONTHS_SHORT = MONTH_NAMES.map((m) => m.slice(0, 3));

const pad = (n: number) => String(n).padStart(2, "0");

export const monthOf = (year: number, month: number) => `${year}-${pad(month)}`;
export const yearOf = (period: string) => Number(period.slice(0, 4));
/** 1–12, or null for a Full Year. */
export const monthNumber = (period: string) => (isFullYear(period) ? null : Number(period.slice(5, 7)));
export const isFullYear = (period: string) => period.length === 4;
export const isMonth = (period: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(period);

/** This month by the device's clock. */
export function currentMonth(now: Date = new Date()): string {
  return monthOf(now.getFullYear(), now.getMonth() + 1);
}

/** One month over, across New Year. From a Full Year, back is its December and forward its January. */
export function stepMonth(period: string, delta: -1 | 1): string {
  const month = monthNumber(period);
  const year = yearOf(period);
  if (month === null) return monthOf(year, delta < 0 ? 12 : 1);
  if (month + delta < 1) return monthOf(year - 1, 12);
  if (month + delta > 12) return monthOf(year + 1, 1);
  return monthOf(year, month + delta);
}

/** "December". Empty for a Full Year. */
export function monthName(period: string): string {
  const month = monthNumber(period);
  return month === null ? "" : MONTH_NAMES[month - 1];
}

/** "December 2026", "Full Year 2026". */
export function periodLabel(period: string): string {
  return isFullYear(period) ? `Full Year ${period}` : `${monthName(period)} ${yearOf(period)}`;
}

/** A phone's button: "Dec 2026", "Year 2026". */
export function periodShortLabel(period: string): string {
  return isFullYear(period) ? `Year ${period}` : `${monthName(period).slice(0, 3)} ${yearOf(period)}`;
}

/** "Dec" or "Full year", with the year only when it isn't this one. */
export function periodTileLabel(period: string, thisMonth: string): string {
  const base = isFullYear(period) ? "Full year" : monthName(period).slice(0, 3);
  return yearOf(period) === yearOf(thisMonth) ? base : `${base} ${yearOf(period)}`;
}

/** The days of a month a chart shows: up to today in the current month, else all of them. */
export function daysToShow(month: string, now: Date = new Date()): number[] {
  const last = new Date(yearOf(month), monthNumber(month) ?? 0, 0).getDate();
  const end = month === currentMonth(now) ? now.getDate() : last;
  return Array.from({ length: end }, (_, i) => i + 1);
}

type DatedRow = { date?: string; timestamp?: string; month?: string };

/**
 * The household's calendar day a row belongs to, "YYYY-MM-DD".
 *
 * `date` is that day. Without it (TRANSACTIONS_EMIT_DATE=false) the timestamp
 * is read on the device's clock and corrected by `month`, which the server
 * also derives in the household's timezone: timestamp Jan 1 with month 12 is
 * Dec 31 of the year before.
 */
export function rowDay(row: DatedRow): string | null {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(row.date ?? "");
  if (date) return date[0];

  const at = row.timestamp ? new Date(row.timestamp) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const local = at.getMonth() + 1;
  const stated = parseInt(row.month ?? "", 10);
  if (!(stated >= 1 && stated <= 12) || stated === local) {
    return `${monthOf(at.getFullYear(), local)}-${pad(at.getDate())}`;
  }
  // The nearest month of that number, on the side of it the timestamp is.
  const gap = stated - local;
  const year = at.getFullYear() + (gap > 6 ? -1 : gap < -6 ? 1 : 0);
  const earlier = year < at.getFullYear() || (year === at.getFullYear() && gap < 0);
  return `${monthOf(year, stated)}-${earlier ? pad(new Date(year, stated, 0).getDate()) : "01"}`;
}

export function rowInPeriod(row: DatedRow, period: string): boolean {
  return rowDay(row)?.startsWith(`${period}-`) ?? false;
}

/** The month of the earliest row: when this Stash started. Null with no rows. */
export function firstMonthOf(...lists: DatedRow[][]): string | null {
  let first: string | null = null;
  for (const rows of lists) {
    for (const row of rows) {
      const day = rowDay(row);
      if (day && (first === null || day < first)) first = day;
    }
  }
  return first?.slice(0, 7) ?? null;
}

/**
 * The months the picker and arrows reach: from the first year with a
 * transaction through next year, so January can be budgeted ahead of time.
 */
export function pickableRange(firstMonth: string | null, thisMonth: string): { min: string; max: string } {
  const thisYear = yearOf(thisMonth);
  const firstYear = firstMonth ? Math.min(yearOf(firstMonth), thisYear) : thisYear;
  return { min: monthOf(firstYear, 1), max: monthOf(thisYear + 1, 12) };
}
