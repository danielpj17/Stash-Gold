/**
 * `transaction_splits` reads and writes (migration 020). The rules are in
 * lib/splits.ts; this is only storage.
 *
 * Everything degrades to "no splits" until 020 runs: /api/transactions is the
 * whole app's data, so a missing table must never turn it into an error.
 * Every statement filters on user_id (invariant 1).
 */

import type { Sql } from "./db";
import type { CategorySplit } from "./splits";
import type { TransactionRow } from "./transactions";

let tableSeen = false;
let lastMissAt = 0;
const RECHECK_MS = 60_000;

/** Has migration 020 run? Remembered once true; a "no" is re-asked after a minute. */
export async function splitsTableExists(sql: Sql): Promise<boolean> {
  if (tableSeen) return true;
  if (Date.now() - lastMissAt < RECHECK_MS) return false;
  const rows = (await sql`SELECT to_regclass('public.transaction_splits') IS NOT NULL AS ok`) as Array<{ ok: boolean }>;
  if (rows[0]?.ok) {
    tableSeen = true;
    return true;
  }
  lastMissAt = Date.now();
  return false;
}

/** Split lines by transaction id: all of the scope's, or just `ids`. */
export async function loadSplits(sql: Sql, userId: string, ids?: string[]): Promise<Map<string, CategorySplit[]>> {
  const out = new Map<string, CategorySplit[]>();
  if (ids && ids.length === 0) return out;
  if (!(await splitsTableExists(sql))) return out;
  const rows = (ids
    ? await sql`
        SELECT transaction_id, category, amount FROM transaction_splits
         WHERE user_id = ${userId} AND transaction_id = ANY(${ids}::text[])
         ORDER BY transaction_id, position`
    : await sql`
        SELECT transaction_id, category, amount FROM transaction_splits
         WHERE user_id = ${userId}
         ORDER BY transaction_id, position`) as Array<{ transaction_id: string; category: string; amount: string }>;
  for (const r of rows) {
    const list = out.get(r.transaction_id) ?? [];
    list.push({ category: r.category, amount: Number(r.amount) });
    out.set(r.transaction_id, list);
  }
  return out;
}

/**
 * Adds `splits` to the expense rows (keyed by `rowId`) that have any. Rows
 * without lines are left exactly as they were, so an unsplit Stash returns
 * byte-identical JSON.
 */
export async function attachSplits(
  sql: Sql,
  userId: string,
  rows: TransactionRow[],
  opts: { only?: boolean } = {},
): Promise<TransactionRow[]> {
  const ids = opts.only ? rows.map((r) => String(r.rowId ?? "")).filter(Boolean) : undefined;
  const byId = await loadSplits(sql, userId, ids);
  if (byId.size === 0) return rows;
  return rows.map((r) => {
    const splits = byId.get(String(r.rowId ?? ""));
    return splits ? { ...r, splits } : r;
  });
}

/**
 * The statements that replace a row's lines with `splits` (none = clear).
 * Returned, not run, so a caller puts them in its own sql.transaction.
 *
 * `onlyIfNeedsReview` makes both statements apply only while the row is still
 * waiting in To categorize, matching the categorize POST's conditional update:
 * when the other person filed it first, their split stands.
 */
export function replaceSplitsStatements(
  sql: Sql,
  userId: string,
  transactionId: string,
  splits: CategorySplit[],
  opts: { onlyIfNeedsReview?: boolean } = {},
) {
  const positions = splits.map((_, i) => i);
  const categories = splits.map((s) => s.category);
  const amounts = splits.map((s) => s.amount.toFixed(2));
  if (opts.onlyIfNeedsReview) {
    return [
      sql`
        DELETE FROM transaction_splits
         WHERE user_id = ${userId} AND transaction_id = ${transactionId}
           AND EXISTS (SELECT 1 FROM transactions t
                        WHERE t.user_id = ${userId} AND t.id = ${transactionId}
                          AND t.review_status = 'needs_review' AND t.kind <> 'transfer')
      `,
      sql`
        INSERT INTO transaction_splits (user_id, transaction_id, position, category, amount)
        SELECT ${userId}::uuid, ${transactionId}, x.p, x.c, x.a
          FROM unnest(${positions}::int[], ${categories}::text[], ${amounts}::numeric[]) AS x(p, c, a)
         WHERE EXISTS (SELECT 1 FROM transactions t
                        WHERE t.user_id = ${userId} AND t.id = ${transactionId}
                          AND t.review_status = 'needs_review' AND t.kind <> 'transfer')
      `,
    ];
  }
  return [
    sql`DELETE FROM transaction_splits WHERE user_id = ${userId} AND transaction_id = ${transactionId}`,
    sql`
      INSERT INTO transaction_splits (user_id, transaction_id, position, category, amount)
      SELECT ${userId}::uuid, ${transactionId}, x.p, x.c, x.a
        FROM unnest(${positions}::int[], ${categories}::text[], ${amounts}::numeric[]) AS x(p, c, a)
    `,
  ];
}

/** Clears a row's lines when it stops being an expense. A no-op before 020. */
export async function clearSplits(sql: Sql, userId: string, transactionId: string): Promise<void> {
  if (!(await splitsTableExists(sql))) return;
  await sql`DELETE FROM transaction_splits WHERE user_id = ${userId} AND transaction_id = ${transactionId}`;
}
