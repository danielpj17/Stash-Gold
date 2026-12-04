/**
 * Net Worth on the server: today's figures for a scope, the daily snapshot
 * the scheduler takes, and the history the page charts. Every read and write
 * is scoped on `userId`, the data scope (invariant 1).
 *
 * Today's figures run the page's own math — `computeAccountBalances` over the
 * same rows `/api/transactions` returns, then `buildNetWorthItems` — minus
 * live prices, so a snapshot is the brokerage's figure, not a minute's quote.
 */
import type { Sql } from "@/lib/db";
import { listAccounts, type FinancialAccount } from "@/lib/accounts";
import { loadScopeTimezone } from "@/lib/email/context";
import { localDate } from "@/lib/email/occurredAt";
import { errorMessage } from "@/lib/logError";
import { loadBankBalances } from "@/lib/plaid/balances";
import { loadInvestments } from "@/lib/plaid/holdings";
import { feedStatementLines, type FeedEventRow } from "@/lib/plaid/statementLines";
import { loadStatementBalanceInputs, type StatementBalanceInputs } from "@/lib/statementBalances";
import {
  EXPENSE_SELECT_FIELDS,
  TRANSACTION_JOINS,
  TRANSFER_SELECT_FIELDS,
  stripDateIfDisabled,
  type TransactionRow,
} from "@/lib/transactions";
import {
  computeAccountBalances,
  type AccountAnchor,
} from "@/services/accountBalancesService";
import {
  normalizeRow,
  normalizeTransferRow,
  type SheetRow,
  type TransferRow,
} from "@/services/transactionsApi";
import {
  buildNetWorthItems,
  summarizeNetWorth,
  type InvestmentAccountInput,
  type ManualItemInput,
  type NetWorthItem,
  type NetWorthTotals,
} from "@/lib/netWorth/items";
import {
  accountDailyDeltas,
  historyStart,
  rebuildHistory,
  sumValueSeries,
  type DatedAmounts,
  type HistoryItemInput,
  type NetWorthHistory,
  type StoredSnapshot,
} from "@/lib/netWorth/history";

/** A snapshot is refreshed at most this often: the day's last one stands. */
export const SNAPSHOT_EVERY_MINUTES = 55;
/** Scopes one tick snapshots at most (the rest wait for the next tick). */
const SNAPSHOTS_PER_TICK = 25;

function isUndefinedTable(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "42P01";
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

type ManualRow = ManualItemInput & { acquisitionDate: string | null };

type NetWorthInputs = {
  accounts: FinancialAccount[];
  anchors: AccountAnchor[];
  statementInputs: StatementBalanceInputs;
  rows: SheetRow[];
  transfers: TransferRow[];
  investments: InvestmentAccountInput[];
  manualAssets: ManualRow[];
  manualLiabilities: ManualRow[];
};

async function loadManual(sql: Sql, userId: string, table: "assets" | "liabilities"): Promise<ManualRow[]> {
  const rows = (table === "assets"
    ? await sql`
        SELECT id, name, value, category, to_char(acquisition_date, 'YYYY-MM-DD') AS acquisition_date, updated_at
          FROM manual_assets WHERE user_id = ${userId}
      `
    : await sql`
        SELECT id, name, value, category, to_char(acquisition_date, 'YYYY-MM-DD') AS acquisition_date, updated_at
          FROM manual_liabilities WHERE user_id = ${userId}
      `) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    value: num(r.value),
    category: String(r.category ?? ""),
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : null,
    acquisitionDate: typeof r.acquisition_date === "string" ? r.acquisition_date : null,
  }));
}

/**
 * Everything today's figures are built from. Throws if any of it fails —
 * a snapshot missing a statement or a brokerage would record a wrong day —
 * except investments before migration 014, which simply don't exist yet.
 */
async function loadInputs(sql: Sql, userId: string): Promise<NetWorthInputs> {
  const [accounts, anchorRows, statements, bankBalances, expenseRows, transferRows, manualAssets, manualLiabilities, investments] =
    await Promise.all([
      listAccounts(sql, userId),
      sql`SELECT account_name, confirmed_balance, as_of_date FROM account_anchors WHERE user_id = ${userId}` as Promise<
        Array<Record<string, unknown>>
      >,
      loadStatementBalanceInputs(sql, userId),
      loadBankBalances(sql, userId),
      // The same rows, in the same order, as /api/transactions' GET.
      sql(
        `SELECT ${EXPENSE_SELECT_FIELDS}
           FROM transactions t
           ${TRANSACTION_JOINS}
          WHERE t.user_id = $1 AND t.kind IN ('expense', 'income')
          ORDER BY t.created_at ASC, t.id ASC`,
        [userId],
      ) as Promise<TransactionRow[]>,
      sql(
        `SELECT ${TRANSFER_SELECT_FIELDS}
           FROM transactions t
           ${TRANSACTION_JOINS}
          WHERE t.user_id = $1 AND t.kind = 'transfer'
          ORDER BY t.created_at ASC, t.id ASC`,
        [userId],
      ) as Promise<TransactionRow[]>,
      loadManual(sql, userId, "assets"),
      loadManual(sql, userId, "liabilities"),
      loadInvestments(sql, userId).catch((err) => {
        if (isUndefinedTable(err)) return null;
        throw err;
      }),
    ]);

  return {
    // What the page's AccountsContext calls activeAccounts, in the user's order.
    accounts: accounts.filter((a) => !a.isDeleted && a.isActive),
    anchors: anchorRows.map((r) => ({
      accountName: String(r.account_name ?? ""),
      confirmedBalance: num(r.confirmed_balance),
      asOfDate: String(r.as_of_date ?? ""),
    })),
    statementInputs: { ...statements, bankBalances },
    rows: expenseRows.map((r) => normalizeRow(stripDateIfDisabled(r) as Record<string, unknown>)),
    transfers: transferRows.map((r) => normalizeTransferRow(stripDateIfDisabled(r) as Record<string, unknown>)),
    investments: (investments?.accounts ?? []).map((a) => ({
      accountId: a.accountId,
      name: a.name,
      institution: a.institution,
      value: a.value,
      baseValue: a.baseValue,
      valueAsOf: a.valueAsOf,
      live: false,
      linkedAccountId: a.linkedAccountId,
    })),
    manualAssets,
    manualLiabilities,
  };
}

function itemsFrom(inputs: NetWorthInputs): NetWorthItem[] {
  const balances = computeAccountBalances(
    inputs.rows,
    inputs.transfers,
    inputs.anchors,
    inputs.accounts,
    inputs.statementInputs,
  );
  return buildNetWorthItems({
    accounts: inputs.accounts,
    balances,
    bankBalances: inputs.statementInputs.bankBalances,
    statements: inputs.statementInputs.statements,
    investments: inputs.investments,
    manualAssets: inputs.manualAssets,
    manualLiabilities: inputs.manualLiabilities,
  });
}

async function scopeToday(sql: Sql, userId: string): Promise<string> {
  return localDate(new Date().toISOString(), await loadScopeTimezone(sql, userId));
}

export type NetWorthNow = { today: string; items: NetWorthItem[]; totals: NetWorthTotals };

export async function loadNetWorthNow(sql: Sql, userId: string): Promise<NetWorthNow> {
  const [inputs, today] = await Promise.all([loadInputs(sql, userId), scopeToday(sql, userId)]);
  const items = itemsFrom(inputs);
  return { today, items, totals: summarizeNetWorth(items) };
}

/** Today's snapshot for one scope: written, or refreshed if the last is older than the throttle. */
export async function writeSnapshot(sql: Sql, userId: string): Promise<void> {
  const now = await loadNetWorthNow(sql, userId);
  const items: StoredSnapshot["items"] = {};
  for (const item of now.items) items[item.key] = { b: item.bucket, v: item.value };
  const t = now.totals;
  await sql`
    INSERT INTO net_worth_snapshots
      (user_id, snapshot_date, net_worth, cash, investments, physical, liabilities, items, taken_at)
    VALUES (${userId}, ${now.today}::date, ${t.netWorth}, ${t.cash}, ${t.investments}, ${t.physical},
            ${t.liabilities}, ${JSON.stringify(items)}::jsonb, now())
    ON CONFLICT (user_id, snapshot_date) DO UPDATE
      SET net_worth = EXCLUDED.net_worth, cash = EXCLUDED.cash, investments = EXCLUDED.investments,
          physical = EXCLUDED.physical, liabilities = EXCLUDED.liabilities, items = EXCLUDED.items,
          taken_at = now()
  `;
}

export type SnapshotReport = { due: number; written: number; failed: number; missingTable?: true };

/**
 * The scheduler's part (`/api/plaid/tick`, every 15 minutes from
 * cron-job.org): every scope with something to count whose snapshot is older
 * than SNAPSHOT_EVERY_MINUTES gets today's refreshed. Hourly at most, so the
 * last one of each day is that day's close. A household is one scope: its
 * members (`data_owner_id` set) have no data of their own.
 */
export async function snapshotDueScopes(sql: Sql): Promise<SnapshotReport> {
  let due: Array<{ id: string }>;
  try {
    due = (await sql`
      SELECT u.id
        FROM users u
       WHERE u.data_owner_id IS NULL
         AND (EXISTS (SELECT 1 FROM financial_accounts f WHERE f.user_id = u.id AND f.deleted_at IS NULL)
              OR EXISTS (SELECT 1 FROM manual_assets a WHERE a.user_id = u.id)
              OR EXISTS (SELECT 1 FROM manual_liabilities l WHERE l.user_id = u.id))
         AND NOT EXISTS (
               SELECT 1 FROM net_worth_snapshots s
                WHERE s.user_id = u.id
                  AND s.taken_at > now() - make_interval(mins => ${SNAPSHOT_EVERY_MINUTES}))
       ORDER BY u.id
       LIMIT ${SNAPSHOTS_PER_TICK}
    `) as Array<{ id: string }>;
  } catch (err) {
    if (isUndefinedTable(err)) return { due: 0, written: 0, failed: 0, missingTable: true };
    throw err;
  }
  let written = 0;
  let failed = 0;
  for (const { id } of due) {
    try {
      await writeSnapshot(sql, String(id));
      written += 1;
    } catch (err) {
      failed += 1;
      console.error("net-worth: snapshot failed", errorMessage(err));
    }
  }
  return { due: due.length, written, failed };
}

async function loadSnapshots(sql: Sql, userId: string): Promise<StoredSnapshot[]> {
  try {
    const rows = (await sql`
      SELECT to_char(snapshot_date, 'YYYY-MM-DD') AS date, net_worth, cash, investments, physical, liabilities, items
        FROM net_worth_snapshots
       WHERE user_id = ${userId}
       ORDER BY snapshot_date ASC
    `) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      date: String(r.date),
      netWorth: num(r.net_worth),
      cash: num(r.cash),
      investments: num(r.investments),
      physical: num(r.physical),
      liabilities: num(r.liabilities),
      items: r.items && typeof r.items === "object" ? (r.items as StoredSnapshot["items"]) : {},
    }));
  } catch (err) {
    // Before migration 019 the chart is the rebuild alone.
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

/**
 * Every posted bank-feed line on the scope's Stash accounts, money-in
 * positive. Reads fields of the stored line, never the line itself (the
 * same rule as lib/plaid/statementFeed.ts).
 */
async function loadFeedMovements(sql: Sql, userId: string): Promise<Record<string, Array<{ date: string; amount: number }>>> {
  const rows = (await sql`
    SELECT pa.financial_account_id::text AS financial_account_id,
           e.gmail_message_id, e.status, e.transaction_id, e.parsed,
           (e.raw_text::jsonb)->>'amount'                   AS raw_amount,
           (e.raw_text::jsonb)->>'date'                     AS raw_date,
           (e.raw_text::jsonb)->>'authorized_date'          AS raw_authorized_date,
           (e.raw_text::jsonb)->>'pending'                  AS raw_pending,
           (e.raw_text::jsonb)->>'iso_currency_code'        AS raw_currency,
           (e.raw_text::jsonb)->>'unofficial_currency_code' AS raw_unofficial_currency,
           NULL::text AS raw_name, NULL::text AS raw_merchant_name, NULL::text AS raw_original_description
      FROM email_events e
      JOIN plaid_accounts pa ON pa.user_id = e.user_id AND pa.account_id = e.feed_account_id
     WHERE e.user_id = ${userId}
       AND e.feed = 'plaid'
       AND pa.financial_account_id IS NOT NULL
       AND NOT pa.skip
       AND COALESCE(pa.type, '') <> 'investment'
     ORDER BY e.created_at ASC, e.gmail_message_id ASC
  `) as Array<FeedEventRow & { financial_account_id: string }>;
  const byAccount = new Map<string, FeedEventRow[]>();
  for (const r of rows) {
    const list = byAccount.get(r.financial_account_id) ?? [];
    list.push(r);
    byAccount.set(r.financial_account_id, list);
  }
  const out: Record<string, Array<{ date: string; amount: number }>> = {};
  for (const [accountId, list] of byAccount) {
    // Plaid's sign is money OUT positive; a balance moves the other way.
    out[accountId] = feedStatementLines(list).map((l) => ({ date: l.date, amount: -l.plaidAmount }));
  }
  return out;
}

/** Each brokerage account's stored daily values, by Plaid account id, with the Stash account it feeds. */
async function loadInvestmentValues(
  sql: Sql,
  userId: string,
): Promise<Array<{ plaidAccountId: string; linkedAccountId: string | null; values: DatedAmounts }>> {
  try {
    const rows = (await sql`
      SELECT v.account_id, pa.financial_account_id::text AS linked_account_id,
             to_char(v.value_date, 'YYYY-MM-DD') AS value_date, v.value
        FROM plaid_investment_values v
        JOIN plaid_accounts pa ON pa.user_id = v.user_id AND pa.account_id = v.account_id
       WHERE v.user_id = ${userId} AND NOT pa.skip
       ORDER BY v.value_date ASC
    `) as Array<Record<string, unknown>>;
    const byAccount = new Map<string, { plaidAccountId: string; linkedAccountId: string | null; values: DatedAmounts }>();
    for (const r of rows) {
      const id = String(r.account_id);
      const entry = byAccount.get(id) ?? {
        plaidAccountId: id,
        linkedAccountId: r.linked_account_id ? String(r.linked_account_id) : null,
        values: [],
      };
      entry.values.push([String(r.value_date), num(r.value)]);
      byAccount.set(id, entry);
    }
    return [...byAccount.values()];
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

/** The chart's data: one point per day, snapshots where recorded, the rebuild between. */
export async function loadNetWorthHistory(sql: Sql, userId: string): Promise<NetWorthHistory> {
  const [inputs, today, snapshots, feedLines, investmentValues] = await Promise.all([
    loadInputs(sql, userId),
    scopeToday(sql, userId),
    loadSnapshots(sql, userId),
    loadFeedMovements(sql, userId),
    loadInvestmentValues(sql, userId),
  ]);
  const items = itemsFrom(inputs);

  const deltas = accountDailyDeltas({
    accounts: inputs.accounts,
    rows: inputs.rows,
    transfers: inputs.transfers,
    anchors: inputs.anchors,
    statementInputs: inputs.statementInputs,
    feedLines,
  });
  const valuesByStash = new Map<string, DatedAmounts[]>();
  const valuesByPlaid = new Map<string, DatedAmounts>();
  for (const v of investmentValues) {
    valuesByPlaid.set(v.plaidAccountId, v.values);
    if (v.linkedAccountId) {
      valuesByStash.set(v.linkedAccountId, [...(valuesByStash.get(v.linkedAccountId) ?? []), v.values]);
    }
  }
  const acquired = new Map<string, string | null>();
  for (const m of inputs.manualAssets) acquired.set(`asset:${m.id}`, m.acquisitionDate);
  for (const m of inputs.manualLiabilities) acquired.set(`liability:${m.id}`, m.acquisitionDate);

  const historyItems: HistoryItemInput[] = items.map((item) => {
    let source: HistoryItemInput["source"];
    if (item.accountId) {
      // A brokerage-fed account follows the brokerage's daily values: its
      // lines (trades, dividends) are never recorded, so they can't walk it back.
      const series = valuesByStash.get(item.accountId);
      source = series
        ? { kind: "values", values: sumValueSeries(series) }
        : { kind: "deltas", deltas: deltas[item.accountId] ?? [] };
    } else if (item.key.startsWith("plaid:")) {
      source = { kind: "values", values: valuesByPlaid.get(item.key.slice("plaid:".length)) ?? [] };
    } else {
      source = { kind: "since", since: acquired.get(item.key) ?? null };
    }
    return { key: item.key, bucket: item.bucket, current: item.value, source };
  });

  return rebuildHistory({
    today,
    start: historyStart(today, historyItems, snapshots),
    items: historyItems,
    snapshots,
  });
}
