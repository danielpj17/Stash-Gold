/**
 * Net worth over time — PURE. The server (lib/netWorth/server.ts) loads the
 * inputs; everything that decides a number is here, and unit-tested.
 *
 * Two sources, merged per day:
 *
 * - **Snapshots** (`net_worth_snapshots`, migration 019): what the scheduler
 *   recorded that day. Exact. A snapshot day shows the snapshot, whole.
 * - **The rebuild** for every other day: walk back from today's figures.
 *   An account moves by what Stash knows moved it — its bank-feed lines and
 *   uploaded statement rows, or its logged entries where it has neither;
 *   an investment account follows the brokerage's stored daily values; a
 *   manual asset or liability is its current value from its acquisition
 *   date (0 before it). Before an account's earliest known movement it is
 *   held flat. Approximate, and marked so (`recorded` false).
 *
 * Today is always today's own figures (the page swaps in live prices).
 */
import type { FinancialAccount } from "@/lib/accounts";
import type { StatementBalanceInputs } from "@/lib/statementBalances";
import {
  entryDateKey,
  toDateKey,
  type AccountAnchor,
} from "@/services/accountBalancesService";
import type { SheetRow, TransferRow } from "@/services/transactionsApi";
import type { NetWorthBucket } from "@/lib/netWorth/items";

/** How far back the rebuild reaches at most: three years of daily points. */
export const MAX_HISTORY_DAYS = 3 * 366;

export type DatedAmounts = Array<[date: string, amount: number]>;

const cents = (n: number) => Math.round(n * 100) / 100 || 0;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Every day from `start` to `end`, both included. */
export function dateRange(start: string, end: string): string[] {
  const out: string[] = [];
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || start > end) return out;
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

function sortedEntries(map: Map<string, number>): DatedAmounts {
  return [...map.entries()].filter(([, v]) => v !== 0).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * What moved each Stash account, per day, in the account's balance direction
 * (money in +). Mirrors `computeAccountBalances`' choice of source:
 *
 * - **Fed by a bank connection** (its balance is the bank's): the feed's
 *   posted lines (`feedLines`, already money-in +), and uploaded statement rows
 *   dated before the earliest feed line. Logged entries don't move a bank's
 *   posted balance, so they aren't used — unless the account has neither,
 *   when entries are the best evidence there is.
 * - **Uploaded statements**: every statement row, plus the logged entries
 *   after the last statement row (or anchor) that no bank line has claimed
 *   and nobody dismissed — exactly the ones its balance counts.
 * - **Neither**: every logged entry, dated as the balance dates it (UTC).
 *
 * An anchor is not a movement: it pins today's balance, and walking back
 * through the statement rows before it is still right.
 */
export function accountDailyDeltas(input: {
  accounts: Array<Pick<FinancialAccount, "id">>;
  rows: SheetRow[];
  transfers: TransferRow[];
  anchors: AccountAnchor[];
  statementInputs: StatementBalanceInputs | null;
  feedLines?: Record<string, Array<{ date: string; amount: number }>>;
}): Record<string, DatedAmounts> {
  const statements = input.statementInputs?.statements ?? {};
  const bankBalances = input.statementInputs?.bankBalances ?? {};
  const reconciled = new Set(input.statementInputs?.reconciledEntryKeys ?? []);
  const dismissed = new Set(input.statementInputs?.dismissedEntryKeys ?? []);
  const transferLegs = input.statementInputs?.transferLegAccounts ?? {};
  const anchorDate = new Map<string, string>();
  for (const a of input.anchors) {
    const key = String(a.accountName ?? "").trim();
    if (key && Number.isFinite(a.confirmedBalance)) anchorDate.set(key, toDateKey(a.asOfDate));
  }

  type Mode = { kind: "statement-only" } | { kind: "statement"; pendingAfter: string } | { kind: "entries" };
  const modes = new Map<string, Mode>();
  const deltas = new Map<string, Map<string, number>>();
  const add = (id: string, date: string, amount: number) => {
    if (!DATE_RE.test(date) || !Number.isFinite(amount) || amount === 0) return;
    const m = deltas.get(id)!;
    m.set(date, (m.get(date) ?? 0) + amount);
  };

  for (const account of input.accounts) {
    const id = account.id;
    deltas.set(id, new Map());
    const summary = statements[id];
    const hasStatement = !!summary && summary.rowCount > 0;
    const feed = (input.feedLines?.[id] ?? []).filter((l) => DATE_RE.test(l.date));
    if (bankBalances[id] && (feed.length > 0 || hasStatement)) {
      const cutover = feed.length > 0 ? feed.reduce((min, l) => (l.date < min ? l.date : min), feed[0].date) : null;
      for (const [date, net] of summary?.daily ?? []) {
        if (cutover === null || date < cutover) add(id, date, net);
      }
      for (const line of feed) add(id, line.date, line.amount);
      modes.set(id, { kind: "statement-only" });
    } else if (hasStatement) {
      for (const [date, net] of summary.daily) add(id, date, net);
      const anchor = anchorDate.get(id) ?? "";
      modes.set(id, { kind: "statement", pendingAfter: summary.lastDate > anchor ? summary.lastDate : anchor });
    } else {
      modes.set(id, { kind: "entries" });
    }
  }

  /** The date an entry moves `id` on, or null when its balance doesn't count it. */
  const entryDate = (id: string, row: { date?: string; timestamp?: string }, covered: boolean): string | null => {
    const mode = modes.get(id);
    if (!mode || mode.kind === "statement-only") return null;
    if (mode.kind === "entries") return toDateKey(row.timestamp) || null;
    if (covered) return null;
    const date = entryDateKey(row);
    return date && date > mode.pendingAfter ? date : null;
  };

  for (const t of input.transfers) {
    const amount = Number(t.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const rowId = String(t.transferRowId ?? "");
    const isDismissed = rowId !== "" && dismissed.has(`Transfers:${rowId}`);
    const legs = (rowId && transferLegs[rowId]) || [];
    const from = String(t.transferFrom ?? "").trim();
    const to = String(t.transferTo ?? "").trim();
    if (deltas.has(from)) {
      const date = entryDate(from, t, isDismissed || legs.includes(from));
      if (date) add(from, date, -amount);
    }
    if (deltas.has(to)) {
      const date = entryDate(to, t, isDismissed || legs.includes(to));
      if (date) add(to, date, amount);
    }
  }

  for (const row of input.rows) {
    const amount = Number(row.amount || 0);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const id = String(row.account ?? "").trim();
    if (!deltas.has(id)) continue;
    const rowKey = `Expenses:${String(row.rowId ?? "")}`;
    const covered = row.rowId ? reconciled.has(rowKey) || dismissed.has(rowKey) : false;
    const date = entryDate(id, row, covered);
    if (!date) continue;
    add(id, date, row.expenseType === "Income" ? amount : -amount);
  }

  const out: Record<string, DatedAmounts> = {};
  for (const [id, m] of deltas) out[id] = sortedEntries(m);
  return out;
}

/**
 * Several value series (one per brokerage account) as one: on each date any
 * of them has, the sum of each one's latest value on or before it — or its
 * first value, before it has any.
 */
export function sumValueSeries(series: DatedAmounts[]): DatedAmounts {
  const lists = series
    .map((s) => s.filter(([d, v]) => DATE_RE.test(d) && Number.isFinite(v)).sort((a, b) => (a[0] < b[0] ? -1 : 1)))
    .filter((s) => s.length > 0);
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0];
  const dates = [...new Set(lists.flatMap((s) => s.map(([d]) => d)))].sort();
  const idx = lists.map(() => 0);
  return dates.map((date) => {
    let total = 0;
    lists.forEach((s, k) => {
      while (idx[k] + 1 < s.length && s[idx[k] + 1][0] <= date) idx[k] += 1;
      total += s[idx[k]][1];
    });
    return [date, cents(total)] as [string, number];
  });
}

export type ItemHistorySource =
  /** Today's value minus what moved after each day. */
  | { kind: "deltas"; deltas: DatedAmounts }
  /** Known values by date: carried forward, the first held flat before it. */
  | { kind: "values"; values: DatedAmounts }
  /** Today's value from `since` on (a manual item's acquisition date), 0 before. */
  | { kind: "since"; since: string | null };

export type HistoryItemInput = {
  key: string;
  bucket: NetWorthBucket;
  /** Today's contribution to net worth (owned +, owed −). */
  current: number;
  source: ItemHistorySource;
};

export type SnapshotTotals = {
  netWorth: number;
  cash: number;
  investments: number;
  physical: number;
  liabilities: number;
};

export type StoredSnapshot = SnapshotTotals & {
  date: string;
  /** Item key → bucket and contribution, as that day saw them. */
  items: Record<string, { b: NetWorthBucket; v: number }>;
};

export type NetWorthHistory = {
  today: string;
  dates: string[];
  /** A recorded day (a snapshot, or today) rather than a rebuilt one. */
  recorded: boolean[];
  totals: { [K in keyof SnapshotTotals]: number[] };
  items: Array<{ key: string; bucket: NetWorthBucket; values: number[] }>;
};

/** The earliest day the inputs know anything about, within MAX_HISTORY_DAYS. */
export function historyStart(
  today: string,
  items: HistoryItemInput[],
  snapshots: Array<Pick<StoredSnapshot, "date">>,
  maxDays = MAX_HISTORY_DAYS,
): string {
  let earliest = today;
  const consider = (d: string | undefined) => {
    if (d && DATE_RE.test(d) && d < earliest) earliest = d;
  };
  for (const item of items) {
    // A manual item's acquisition date doesn't stretch the chart back: a
    // house bought in 2015 says nothing about 2015's other accounts.
    if (item.source.kind === "deltas") consider(item.source.deltas[0]?.[0]);
    if (item.source.kind === "values") consider(item.source.values[0]?.[0]);
  }
  for (const s of snapshots) consider(s.date);
  const floor = addDays(today, -maxDays);
  return earliest < floor ? floor : earliest;
}

function itemSeries(item: HistoryItemInput, dates: string[], today: string): number[] {
  const n = dates.length;
  const out = new Array<number>(n).fill(item.current);
  const src = item.source;
  if (src.kind === "deltas") {
    const byDate = new Map<string, number>();
    for (const [date, amount] of src.deltas) {
      // A movement dated after today is already in today's figure.
      const key = date > today ? today : date;
      byDate.set(key, (byDate.get(key) ?? 0) + amount);
    }
    let v = item.current;
    for (let i = n - 1; i >= 0; i -= 1) {
      out[i] = cents(v);
      v -= byDate.get(dates[i]) ?? 0;
    }
  } else if (src.kind === "values") {
    const values = [...src.values].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (values.length > 0) {
      let k = 0;
      for (let i = 0; i < n; i += 1) {
        while (k + 1 < values.length && values[k + 1][0] <= dates[i]) k += 1;
        out[i] = cents(values[k][1]);
      }
    }
  } else if (src.since) {
    for (let i = 0; i < n; i += 1) if (dates[i] < src.since) out[i] = 0;
  }
  // Today is today's figure, whatever the walk says.
  if (n > 0 && dates[n - 1] === today) out[n - 1] = cents(item.current);
  return out;
}

function totalsOf(entries: Array<{ bucket: NetWorthBucket; value: number }>): SnapshotTotals {
  const s = { cash: 0, investments: 0, physical: 0, liabilities: 0 };
  for (const e of entries) s[e.bucket] += e.value;
  return {
    netWorth: cents(s.cash + s.investments + s.physical + s.liabilities),
    cash: cents(s.cash),
    investments: cents(s.investments),
    physical: cents(s.physical),
    liabilities: cents(-s.liabilities),
  };
}

/** Daily history from `start` to `today`: snapshots where recorded, the rebuild elsewhere. */
export function rebuildHistory(input: {
  today: string;
  start: string;
  items: HistoryItemInput[];
  snapshots: StoredSnapshot[];
}): NetWorthHistory {
  const { today } = input;
  const dates = dateRange(input.start <= today ? input.start : today, today);
  const series = input.items.map((item) => ({ key: item.key, bucket: item.bucket, values: itemSeries(item, dates, today) }));
  const snapshotByDate = new Map(input.snapshots.filter((s) => s.date < today).map((s) => [s.date, s]));

  const totals: NetWorthHistory["totals"] = { netWorth: [], cash: [], investments: [], physical: [], liabilities: [] };
  const recorded: boolean[] = [];
  dates.forEach((date, i) => {
    const snap = snapshotByDate.get(date);
    let day: SnapshotTotals;
    if (snap) {
      for (const s of series) s.values[i] = cents(snap.items[s.key]?.v ?? 0);
      day = snap;
    } else {
      day = totalsOf(series.map((s) => ({ bucket: s.bucket, value: s.values[i] })));
    }
    totals.netWorth.push(cents(day.netWorth));
    totals.cash.push(cents(day.cash));
    totals.investments.push(cents(day.investments));
    totals.physical.push(cents(day.physical));
    totals.liabilities.push(cents(day.liabilities));
    recorded.push(!!snap || date === today);
  });

  return { today, dates, recorded, totals, items: series };
}
