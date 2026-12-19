/**
 * `budget_categories` reads and writes (migration 021). The rules are in
 * lib/categories.ts; this is storage, and the cascades that keep every stored
 * category NAME in step with it.
 *
 * Every statement filters on user_id — the household's scope — including
 * every UPDATE of a stored name (invariant 1). One household renaming or
 * deleting "Dates" can never reach another's rows.
 *
 * Until 021 runs, every household gets the 16 built-in categories, read-only,
 * exactly as before: /api/transactions and the email pipeline depend on this
 * list, so a missing table must never become an error.
 */

import { randomUUID } from "node:crypto";
import type { Sql } from "./db";
import {
  LEGACY_CATEGORIES,
  LEGACY_CATEGORY_ALIASES,
  activeCategoryNames,
  seedCategories,
  type BudgetCategory,
  type CashFlowRole,
  type CategorySeed,
} from "./categories";
import { resolveBudget } from "./budgets";
import type { MonthlyBudgets } from "./budgetCategoryMigration";
import type { CategoryUsage } from "./categoryUsage";

let tableSeen = false;
let lastMissAt = 0;
const RECHECK_MS = 60_000;

/** Has migration 021 run? Remembered once true; a "no" is re-asked after a minute. */
export async function categoriesTableExists(sql: Sql): Promise<boolean> {
  if (tableSeen) return true;
  if (Date.now() - lastMissAt < RECHECK_MS) return false;
  const rows = (await sql`SELECT to_regclass('public.budget_categories') IS NOT NULL AS ok`) as Array<{ ok: boolean }>;
  if (rows[0]?.ok) {
    tableSeen = true;
    return true;
  }
  lastMissAt = Date.now();
  return false;
}

export const NEEDS_MIGRATION_021 =
  "Editing categories needs docs/migrations/021-budget-categories.sql to be run first";

/** The 16, as the list a household sees before 021 runs. */
function legacyList(): BudgetCategory[] {
  return LEGACY_CATEGORIES.map((c, i) => ({
    id: `legacy-${i}`,
    name: c.name,
    color: c.color,
    sortOrder: i,
    archived: false,
    archivedMonth: null,
    tips: c.tips ?? false,
    gasHolds: c.gasHolds ?? false,
    cashFlow: c.cashFlow ?? "spending",
  }));
}

type CategoryDbRow = {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  archived: boolean;
  archived_month: string | null;
  tips: boolean;
  gas_holds: boolean;
  cash_flow: CashFlowRole;
};

function toCategory(r: CategoryDbRow): BudgetCategory {
  return {
    id: r.id,
    name: r.name,
    color: r.color,
    sortOrder: Number(r.sort_order),
    archived: r.archived,
    archivedMonth: r.archived_month,
    tips: r.tips,
    gasHolds: r.gas_holds,
    cashFlow: r.cash_flow,
  };
}

async function selectCategories(sql: Sql, userId: string): Promise<BudgetCategory[]> {
  const rows = (await sql`
    SELECT c.id, c.name, c.color, c.sort_order,
           c.archived_at IS NOT NULL AS archived,
           CASE WHEN c.archived_at IS NULL THEN NULL
                ELSE to_char(c.archived_at AT TIME ZONE COALESCE(u.timezone, 'America/Denver'), 'YYYY-MM') END
             AS archived_month,
           c.tips, c.gas_holds, c.cash_flow
      FROM budget_categories c
      JOIN users u ON u.id = c.user_id
     WHERE c.user_id = ${userId}
     ORDER BY c.sort_order, c.created_at, c.name
  `) as CategoryDbRow[];
  return rows.map(toCategory);
}

/** Archived-at for a seeded extra: long ago, so no past month's budget gains it. */
const SEED_ARCHIVED_AT = "2000-01-01T00:00:00Z";

/**
 * Inserts a household's first categories. ON CONFLICT on the name: two first
 * reads racing each other both seed, and the second changes nothing.
 */
async function seedHousehold(sql: Sql, userId: string): Promise<void> {
  // Old names (Beauty) become their current ones in the stored data, once,
  // here: from now on a household may make a category called Beauty.
  const splitsExist = await hasSplitsTable(sql);
  await sql.transaction(
    Object.entries(LEGACY_CATEGORY_ALIASES).flatMap(([from, to]) => [
      ...renameStatements(sql, userId, [from], to, { budget: "merge" }),
      ...(splitsExist ? moveSplitStatements(sql, userId, [from], to) : []),
    ]),
  );
  const facts = (await sql`
    SELECT (
             EXISTS (SELECT 1 FROM transactions WHERE user_id = ${userId})
             OR EXISTS (SELECT 1 FROM budget_store WHERE user_id = ${userId} AND data <> '{}'::jsonb)
             OR EXISTS (SELECT 1 FROM merchants WHERE user_id = ${userId})
           ) AS has_data,
           ARRAY(
             SELECT DISTINCT category FROM transactions
              WHERE user_id = ${userId} AND kind = 'expense'
                AND category IS NOT NULL AND btrim(category) <> ''
           ) AS used
  `) as Array<{ has_data: boolean; used: string[] | null }>;
  const seeds: CategorySeed[] = seedCategories(Boolean(facts[0]?.has_data), facts[0]?.used ?? []);
  await insertSeeds(sql, userId, seeds, 0);
}

async function insertSeeds(sql: Sql, userId: string, seeds: CategorySeed[], startOrder: number): Promise<void> {
  if (seeds.length === 0) return;
  await sql`
    INSERT INTO budget_categories
      (user_id, id, name, color, sort_order, archived_at, tips, gas_holds, cash_flow)
    SELECT ${userId}::uuid, s.id, s.name, s.color, s.ord, s.archived_at, s.tips, s.gas, s.flow
      FROM unnest(
             ${seeds.map(() => randomUUID())}::uuid[],
             ${seeds.map((s) => s.name)}::text[],
             ${seeds.map((s) => s.color)}::text[],
             ${seeds.map((_, i) => startOrder + i)}::int[],
             ${seeds.map((s) => (s.archived ? SEED_ARCHIVED_AT : null))}::timestamptz[],
             ${seeds.map((s) => Boolean(s.tips))}::boolean[],
             ${seeds.map((s) => Boolean(s.gasHolds))}::boolean[],
             ${seeds.map((s) => s.cashFlow ?? "spending")}::text[]
           ) AS s(id, name, color, ord, archived_at, tips, gas, flow)
    ON CONFLICT (user_id, lower(name)) DO NOTHING
  `;
}

/**
 * The household's categories, archived included, in its order. Creates them
 * on the first read. `editable` is false until migration 021 runs.
 */
export async function loadCategoryState(
  sql: Sql,
  userId: string,
): Promise<{ categories: BudgetCategory[]; editable: boolean }> {
  if (!(await categoriesTableExists(sql))) return { categories: legacyList(), editable: false };
  let categories = await selectCategories(sql, userId);
  if (categories.length === 0) {
    await seedHousehold(sql, userId);
    categories = await selectCategories(sql, userId);
  }
  return { categories, editable: true };
}

export async function loadCategories(sql: Sql, userId: string): Promise<BudgetCategory[]> {
  return (await loadCategoryState(sql, userId)).categories;
}

/** What a new entry, a pick or a rule may use: the household's active names. */
export async function loadActiveCategoryNames(sql: Sql, userId: string): Promise<string[]> {
  return activeCategoryNames(await loadCategories(sql, userId));
}

async function hasSplitsTable(sql: Sql): Promise<boolean> {
  const rows = (await sql`SELECT to_regclass('public.transaction_splits') IS NOT NULL AS ok`) as Array<{ ok: boolean }>;
  return Boolean(rows[0]?.ok);
}

// ---------------------------------------------------------------------------
// What a category is tied to (the delete and archive previews)
// ---------------------------------------------------------------------------

export async function categoryUsage(sql: Sql, userId: string, name: string): Promise<CategoryUsage> {
  const names = [name];
  const [tx, splits, merchants, budget] = await Promise.all([
    sql`
      SELECT count(*)::int AS n, COALESCE(sum(t.amount), 0)::float8 AS total,
             to_char(min(t.occurred_at) AT TIME ZONE COALESCE(u.timezone, 'America/Denver'), 'YYYY-MM-DD') AS first,
             to_char(max(t.occurred_at) AT TIME ZONE COALESCE(u.timezone, 'America/Denver'), 'YYYY-MM-DD') AS last
        FROM transactions t
        JOIN users u ON u.id = t.user_id
       WHERE t.user_id = ${userId} AND t.kind = 'expense' AND t.category = ANY(${names}::text[])
       GROUP BY u.timezone
    ` as unknown as Promise<Array<{ n: number; total: number; first: string | null; last: string | null }>>,
    (async () => {
      if (!(await hasSplitsTable(sql))) return [{ n: 0 }];
      return (await sql`
        SELECT count(*)::int AS n FROM transaction_splits
         WHERE user_id = ${userId} AND category = ANY(${names}::text[])
      `) as Array<{ n: number }>;
    })(),
    sql`
      SELECT id, display_name,
             category = ANY(${names}::text[]) AS auto,
             shortlist && ${names}::text[] AS in_shortlist,
             default_category = ANY(${names}::text[]) AS guess
        FROM merchants
       WHERE user_id = ${userId}
         AND (category = ANY(${names}::text[]) OR default_category = ANY(${names}::text[])
              OR shortlist && ${names}::text[])
       ORDER BY display_name
    ` as unknown as Promise<Array<{ id: string; display_name: string; auto: boolean; in_shortlist: boolean; guess: boolean }>>,
    sql`
      SELECT b.data, to_char(now() AT TIME ZONE COALESCE(u.timezone, 'America/Denver'), 'YYYY-MM') AS this_month
        FROM users u
        LEFT JOIN budget_store b ON b.user_id = u.id
       WHERE u.id = ${userId}
    ` as unknown as Promise<Array<{ data: MonthlyBudgets | null; this_month: string }>>,
  ]);

  const data = budget[0]?.data ?? null;
  const months =
    data && typeof data === "object"
      ? Object.values(data).filter(
          (m) => m && typeof m === "object" && names.some((n) => Number((m as Record<string, number>)[n] ?? 0) > 0),
        ).length
      : 0;
  const thisMonth = budget[0]?.this_month;
  const thisMonthBudget = thisMonth && data ? resolveBudget(thisMonth, data, null, [{ name }])[name] ?? 0 : 0;

  return {
    transactions: {
      count: Number(tx[0]?.n ?? 0),
      total: Number(tx[0]?.total ?? 0),
      first: tx[0]?.first ?? null,
      last: tx[0]?.last ?? null,
    },
    splitLines: Number(splits[0]?.n ?? 0),
    merchants: merchants.map((m) => ({
      id: m.id,
      name: m.display_name,
      auto: Boolean(m.auto),
      shortlist: Boolean(m.in_shortlist),
      guess: Boolean(m.guess),
    })),
    budget: { months, thisMonth: thisMonthBudget },
  };
}

// ---------------------------------------------------------------------------
// Creating, editing, reordering
// ---------------------------------------------------------------------------

export async function insertCategory(sql: Sql, userId: string, seed: CategorySeed): Promise<void> {
  const rows = (await sql`
    SELECT COALESCE(max(sort_order), -1) + 1 AS next FROM budget_categories WHERE user_id = ${userId}
  `) as Array<{ next: number }>;
  await insertSeeds(sql, userId, [seed], Number(rows[0]?.next ?? 0));
}

/**
 * Every statement that renames `from` to `to` in the stored data: rows, split
 * lines, merchant rules, Reconcile's merchant memory and cached matches, and
 * the budget JSON.
 * Returned, not run, so a caller puts them in its own sql.transaction.
 *
 * In the budget, a month that already has `to` gets the two amounts added (a
 * rename never meets an existing name — `categoryNameError` refuses it — but
 * a budget key no category owns can share a month with the new name).
 */
function renameStatements(sql: Sql, userId: string, fromNames: string[], to: string, opts: { budget: "merge" | "drop" }) {
  return [...rowStatements(sql, userId, fromNames, to), ...budgetStatements(sql, userId, fromNames, to, opts.budget)];
}

/**
 * Reconcile's cached matches keep a copy of the matched entry, category
 * included, to show it. Refreshes the copy of every entry now filed under
 * `name`; run after the rows have moved. Display only: no hash or score
 * reads it.
 */
function matchCacheStatement(sql: Sql, userId: string, name: string) {
  return sql`
    UPDATE reconciliation_match_cache m
       SET match_data = jsonb_set(m.match_data, '{matchedSheetExpense,expenseType}', to_jsonb(t.category))
      FROM transactions t
     WHERE m.user_id = ${userId} AND t.user_id = m.user_id AND t.kind = 'expense' AND t.category = ${name}
       AND t.id = m.match_data #>> '{matchedSheetExpense,rowId}'
       AND m.match_data #>> '{matchedSheetExpense,expenseType}' IS DISTINCT FROM t.category
  `;
}

/** Rows, merchant rules, merchant memory and cached matches: `fromNames` become `to`. */
function rowStatements(sql: Sql, userId: string, fromNames: string[], to: string) {
  return [
    sql`
      UPDATE transactions SET category = ${to}, updated_at = now()
       WHERE user_id = ${userId} AND kind = 'expense' AND category = ANY(${fromNames}::text[])
    `,
    sql`
      UPDATE merchants
         SET category = CASE WHEN category = ANY(${fromNames}::text[]) THEN ${to} ELSE category END,
             default_category = CASE WHEN default_category = ANY(${fromNames}::text[]) THEN ${to} ELSE default_category END,
             shortlist = COALESCE((
               SELECT array_agg(x ORDER BY first_at)
                 FROM (
                   SELECT CASE WHEN s.x = ANY(${fromNames}::text[]) THEN ${to} ELSE s.x END AS x, min(s.ord) AS first_at
                     FROM unnest(shortlist) WITH ORDINALITY AS s(x, ord)
                    GROUP BY 1
                 ) d
             ), '{}')
       WHERE user_id = ${userId}
         AND (category = ANY(${fromNames}::text[]) OR default_category = ANY(${fromNames}::text[])
              OR shortlist && ${fromNames}::text[])
    `,
    sql`
      UPDATE reconciliation_merchant_memory SET sheet_category = ${to}
       WHERE user_id = ${userId} AND sheet_category = ANY(${fromNames}::text[])
    `,
    matchCacheStatement(sql, userId, to),
  ];
}

/**
 * The budget JSON: each month's `fromNames` amounts are added into `to`
 * ("merge"), or removed ("drop").
 */
function budgetStatements(sql: Sql, userId: string, fromNames: string[], to: string, mode: "merge" | "drop") {
  return fromNames.map((from) =>
      mode === "merge"
        ? sql`
            UPDATE budget_store SET data = COALESCE((
              SELECT jsonb_object_agg(
                       e.k,
                       CASE WHEN jsonb_typeof(e.v) = 'object' AND e.v ? ${from}::text
                            THEN (e.v - ${from}::text) || jsonb_build_object(
                                   ${to}::text,
                                   COALESCE((e.v ->> ${to}::text)::numeric, 0) + COALESCE((e.v ->> ${from}::text)::numeric, 0))
                            ELSE e.v END)
                FROM jsonb_each(data) AS e(k, v)
            ), '{}'::jsonb)
             WHERE user_id = ${userId} AND data <> '{}'::jsonb
          `
        : sql`
            UPDATE budget_store SET data = COALESCE((
              SELECT jsonb_object_agg(
                       e.k,
                       CASE WHEN jsonb_typeof(e.v) = 'object' THEN e.v - ${from}::text ELSE e.v END)
                FROM jsonb_each(data) AS e(k, v)
            ), '{}'::jsonb)
             WHERE user_id = ${userId} AND data <> '{}'::jsonb
          `,
  );
}

/** Split lines move with their category; a line that lands on its row's own category folds into the rest. */
function moveSplitStatements(sql: Sql, userId: string, from: string[], to: string) {
  return [
    // A row with lines in both: one line, the two amounts added.
    sql`
      UPDATE transaction_splits t
         SET amount = t.amount + o.total
        FROM (
          SELECT transaction_id, sum(amount) AS total FROM transaction_splits
           WHERE user_id = ${userId} AND category = ANY(${from}::text[])
           GROUP BY transaction_id
        ) o
       WHERE t.user_id = ${userId} AND t.transaction_id = o.transaction_id AND t.category = ${to}
    `,
    sql`
      DELETE FROM transaction_splits s
       WHERE s.user_id = ${userId} AND s.category = ANY(${from}::text[])
         AND EXISTS (
           SELECT 1 FROM transaction_splits t
            WHERE t.user_id = s.user_id AND t.transaction_id = s.transaction_id AND t.category = ${to}
         )
    `,
    sql`
      UPDATE transaction_splits SET category = ${to}
       WHERE user_id = ${userId} AND category = ANY(${from}::text[])
    `,
    // The row's own category keeps the rest (lib/splits.ts): a line in it is not a split.
    sql`
      DELETE FROM transaction_splits s
       USING transactions t
       WHERE s.user_id = ${userId} AND t.user_id = s.user_id AND t.id = s.transaction_id
         AND s.category = ${to} AND t.category = ${to}
    `,
  ];
}

/**
 * Renames a category and every place its name is stored, in one transaction.
 * A pending Undo goes: it names categories as they were before this.
 */
export async function renameCategory(sql: Sql, userId: string, id: string, from: string, to: string): Promise<void> {
  const splitsExist = await hasSplitsTable(sql);
  const fromNames = [from];
  await sql.transaction([
    sql`UPDATE budget_categories SET name = ${to} WHERE user_id = ${userId} AND id = ${id}::uuid`,
    ...renameStatements(sql, userId, fromNames, to, { budget: "merge" }),
    ...(splitsExist ? moveSplitStatements(sql, userId, fromNames, to) : []),
    sql`DELETE FROM budget_category_undo WHERE user_id = ${userId}`,
  ]);
}

/** Reorder: the ids in their new order, assigned in one statement. */
export async function reorderCategories(sql: Sql, userId: string, ids: string[]): Promise<void> {
  await sql`
    UPDATE budget_categories AS c
       SET sort_order = o.position
      FROM unnest(${ids}::uuid[], ${ids.map((_, i) => i)}::int[]) AS o(id, position)
     WHERE c.user_id = ${userId}::uuid AND c.id = o.id
  `;
}

// ---------------------------------------------------------------------------
// Deleting (moving everything first) and Undo
// ---------------------------------------------------------------------------

/** How long Undo stays offered after a delete-and-move. */
export const UNDO_WINDOW_MINUTES = 60;

type UndoSnapshot = {
  category: {
    id: string;
    name: string;
    color: string;
    sortOrder: number;
    archived: boolean;
    tips: boolean;
    gasHolds: boolean;
    cashFlow: CashFlowRole;
    archivedAt: string | null;
  };
  target: string | null;
  createdTargetId: string | null;
  addBudget: boolean;
  /** Each moved row and the name it had. */
  rows: Array<{ id: string; category: string }>;
  /** Every split line of every row whose lines the move touched, as they were. */
  splits: Array<{ transaction_id: string; position: number; category: string; amount: string }>;
  splitRowIds: string[];
  merchants: Array<{ id: string; category: string | null; default_category: string | null; shortlist: string[] }>;
  memory: Array<{ fingerprint: string; bank_account_name: string; sheet_category: string }>;
  /** Per budget month that had the category: its amounts for it (and the target) before. */
  budget: Record<string, Record<string, number | null>>;
};

/**
 * Deletes a category. Anything tied to it moves to `target` first (rows,
 * split lines, merchant rules, merchant memory) and, with `addBudget`, its
 * monthly budgets are added into the target's; otherwise they're dropped.
 * `createTarget` makes the target as a new category in the same transaction.
 *
 * Returns the id Undo needs, or null when nothing was tied to it.
 */
export async function deleteCategory(
  sql: Sql,
  userId: string,
  cat: BudgetCategory,
  opts: { target: string | null; createTarget: CategorySeed | null; addBudget: boolean },
): Promise<string | null> {
  const names = [cat.name];
  const target = opts.target;
  const splitsExist = await hasSplitsTable(sql);

  if (!target) {
    // Nothing tied to it (the route checked): drop it and any stray budget keys.
    await sql.transaction([
      sql`DELETE FROM budget_categories WHERE user_id = ${userId} AND id = ${cat.id}::uuid`,
      ...budgetStatements(sql, userId, names, "", "drop"),
    ]);
    return null;
  }

  // What Undo needs, read before anything changes.
  const [rows, splitRows, merchants, memory, budgetRows, meta] = await Promise.all([
    sql`
      SELECT id, category FROM transactions
       WHERE user_id = ${userId} AND kind = 'expense' AND category = ANY(${names}::text[])
    ` as unknown as Promise<Array<{ id: string; category: string }>>,
    splitsExist
      ? (sql`
          SELECT transaction_id, position, category, amount::text AS amount FROM transaction_splits
           WHERE user_id = ${userId}
             AND transaction_id IN (
               SELECT transaction_id FROM transaction_splits
                WHERE user_id = ${userId} AND category = ANY(${names}::text[])
               UNION
               SELECT s.transaction_id FROM transaction_splits s
                 JOIN transactions t ON t.user_id = s.user_id AND t.id = s.transaction_id
                WHERE s.user_id = ${userId} AND t.category = ANY(${names}::text[])
             )
        ` as unknown as Promise<UndoSnapshot["splits"]>)
      : Promise.resolve([] as UndoSnapshot["splits"]),
    sql`
      SELECT id, category, default_category, shortlist FROM merchants
       WHERE user_id = ${userId}
         AND (category = ANY(${names}::text[]) OR default_category = ANY(${names}::text[])
              OR shortlist && ${names}::text[])
    ` as unknown as Promise<UndoSnapshot["merchants"]>,
    sql`
      SELECT fingerprint, bank_account_name, sheet_category FROM reconciliation_merchant_memory
       WHERE user_id = ${userId} AND sheet_category = ANY(${names}::text[])
    ` as unknown as Promise<UndoSnapshot["memory"]>,
    sql`SELECT data FROM budget_store WHERE user_id = ${userId}` as unknown as Promise<Array<{ data: MonthlyBudgets }>>,
    sql`
      SELECT archived_at, sort_order FROM budget_categories WHERE user_id = ${userId} AND id = ${cat.id}::uuid
    ` as unknown as Promise<Array<{ archived_at: string | null; sort_order: number }>>,
  ]);

  const budget: UndoSnapshot["budget"] = {};
  for (const [month, values] of Object.entries(budgetRows[0]?.data ?? {})) {
    if (!values || typeof values !== "object") continue;
    if (!names.some((n) => n in values)) continue;
    const entry: Record<string, number | null> = {};
    for (const n of [...names, target]) entry[n] = n in values ? Number(values[n]) : null;
    budget[month] = entry;
  }

  const createdTargetId = opts.createTarget ? randomUUID() : null;
  const undoId = randomUUID();
  const snapshot: UndoSnapshot = {
    category: {
      id: cat.id,
      name: cat.name,
      color: cat.color,
      sortOrder: Number(meta[0]?.sort_order ?? cat.sortOrder),
      archived: cat.archived,
      tips: cat.tips,
      gasHolds: cat.gasHolds,
      cashFlow: cat.cashFlow,
      archivedAt: meta[0]?.archived_at ? new Date(meta[0].archived_at).toISOString() : null,
    },
    target,
    createdTargetId,
    addBudget: opts.addBudget,
    rows,
    splits: splitRows,
    splitRowIds: [...new Set(splitRows.map((s) => s.transaction_id))],
    merchants,
    memory,
    budget,
  };

  const create = opts.createTarget;
  await sql.transaction([
    ...(create
      ? [
          sql`
            INSERT INTO budget_categories (user_id, id, name, color, sort_order, tips, gas_holds, cash_flow)
            VALUES (${userId}::uuid, ${createdTargetId}::uuid, ${create.name}, ${create.color},
                    ${snapshot.category.sortOrder}, ${Boolean(create.tips)}, ${Boolean(create.gasHolds)},
                    ${create.cashFlow ?? "spending"})
          `,
        ]
      : []),
    sql`DELETE FROM budget_categories WHERE user_id = ${userId} AND id = ${cat.id}::uuid`,
    ...renameStatements(sql, userId, names, target, { budget: opts.addBudget ? "merge" : "drop" }),
    ...(splitsExist ? moveSplitStatements(sql, userId, names, target) : []),
    sql`DELETE FROM budget_category_undo WHERE user_id = ${userId}`,
    sql`
      INSERT INTO budget_category_undo (user_id, id, snapshot)
      VALUES (${userId}::uuid, ${undoId}::uuid, ${JSON.stringify(snapshot)}::jsonb)
    `,
  ]);
  return undoId;
}

/**
 * The months Undo writes: each gets the deleted category's amounts back, and
 * the target gives up what the delete added to it — subtracted, not reset, so
 * a budget edited since keeps the edit. PURE.
 */
export function undoBudgetPatch(
  data: MonthlyBudgets,
  s: Pick<UndoSnapshot, "budget" | "target" | "addBudget">,
): MonthlyBudgets {
  const patch: MonthlyBudgets = {};
  for (const [month, before] of Object.entries(s.budget)) {
    const next: Record<string, number> = { ...(data[month] ?? {}) };
    let moved = 0;
    for (const [name, value] of Object.entries(before)) {
      if (name === s.target || value === null) continue;
      next[name] = value;
      moved += value;
    }
    if (s.target && s.addBudget) {
      const left = Math.max(0, Math.round(((next[s.target] ?? 0) - moved) * 100) / 100);
      if (left === 0 && before[s.target] === null) delete next[s.target];
      else next[s.target] = left;
    }
    patch[month] = next;
  }
  return patch;
}

/**
 * Puts a delete-and-move back: the category, its rows (only those still in
 * the target), their split lines, merchant rules, merchant memory and its
 * budgets. Refused after UNDO_WINDOW_MINUTES, or when a category of that name
 * has been made since.
 */
export async function undoDelete(sql: Sql, userId: string, undoId: string): Promise<{ error: string } | { ok: true }> {
  const found = (await sql`
    SELECT snapshot, created_at > now() - make_interval(mins => ${UNDO_WINDOW_MINUTES}) AS fresh
      FROM budget_category_undo
     WHERE user_id = ${userId} AND id = ${undoId}::uuid
  `) as Array<{ snapshot: UndoSnapshot; fresh: boolean }>;
  const row = found[0];
  if (!row) return { error: "There's nothing to undo — it may already have been undone." };
  if (!row.fresh) return { error: `Undo is only offered for ${UNDO_WINDOW_MINUTES} minutes after a delete.` };
  const s = row.snapshot;

  const clash = (await sql`
    SELECT 1 FROM budget_categories WHERE user_id = ${userId} AND lower(name) = lower(${s.category.name})
  `) as unknown[];
  if (clash.length > 0) {
    return { error: `There's a category called ${s.category.name} again, so this can't be undone.` };
  }

  const splitsExist = await hasSplitsTable(sql);
  const current = (await sql`SELECT data FROM budget_store WHERE user_id = ${userId}`) as Array<{ data: MonthlyBudgets }>;
  const patch = undoBudgetPatch(current[0]?.data ?? {}, s);

  const c = s.category;
  const target = s.target ?? "";
  // Split lines added to a created target since the delete (the moved ones go back below).
  const targetHasSplits =
    splitsExist && s.createdTargetId
      ? ((await sql`
          SELECT 1 FROM transaction_splits
           WHERE user_id = ${userId} AND category = ${target}
             AND NOT (transaction_id = ANY(${s.splitRowIds}::text[]))
           LIMIT 1
        `) as unknown[]).length > 0
      : false;
  await sql.transaction([
    sql`
      INSERT INTO budget_categories
        (user_id, id, name, color, sort_order, archived_at, tips, gas_holds, cash_flow)
      VALUES (${userId}::uuid, ${c.id}::uuid, ${c.name}, ${c.color}, ${c.sortOrder},
              ${c.archivedAt}::timestamptz, ${c.tips}, ${c.gasHolds}, ${c.cashFlow})
    `,
    sql`
      UPDATE transactions t SET category = r.category, updated_at = now()
        FROM unnest(${s.rows.map((r) => r.id)}::text[], ${s.rows.map((r) => r.category)}::text[]) AS r(id, category)
       WHERE t.user_id = ${userId} AND t.id = r.id AND t.category = ${target}
    `,
    matchCacheStatement(sql, userId, c.name),
    ...(splitsExist && s.splitRowIds.length > 0
      ? [
          sql`
            DELETE FROM transaction_splits
             WHERE user_id = ${userId} AND transaction_id = ANY(${s.splitRowIds}::text[])
          `,
          sql`
            INSERT INTO transaction_splits (user_id, transaction_id, position, category, amount)
            SELECT ${userId}::uuid, l.transaction_id, l.position, l.category, l.amount
              FROM unnest(
                     ${s.splits.map((l) => l.transaction_id)}::text[],
                     ${s.splits.map((l) => l.position)}::int[],
                     ${s.splits.map((l) => l.category)}::text[],
                     ${s.splits.map((l) => l.amount)}::numeric[]
                   ) AS l(transaction_id, position, category, amount)
             WHERE EXISTS (SELECT 1 FROM transactions t WHERE t.user_id = ${userId} AND t.id = l.transaction_id)
          `,
        ]
      : []),
    sql`
      UPDATE merchants m
         SET category = r.category, default_category = r.default_category, shortlist = r.shortlist
        FROM jsonb_to_recordset(${JSON.stringify(s.merchants)}::jsonb)
             AS r(id uuid, category text, default_category text, shortlist text[])
       WHERE m.user_id = ${userId} AND m.id = r.id
    `,
    sql`
      UPDATE reconciliation_merchant_memory mm SET sheet_category = r.sheet_category
        FROM jsonb_to_recordset(${JSON.stringify(s.memory)}::jsonb)
             AS r(fingerprint text, bank_account_name text, sheet_category text)
       WHERE mm.user_id = ${userId} AND mm.fingerprint = r.fingerprint
         AND mm.bank_account_name = r.bank_account_name AND mm.sheet_category = ${target}
    `,
    ...(Object.keys(patch).length > 0
      ? [
          sql`
            UPDATE budget_store SET data = data || ${JSON.stringify(patch)}::jsonb
             WHERE user_id = ${userId}
          `,
        ]
      : []),
    // A target made by the delete goes again if nothing else uses it now.
    ...(s.createdTargetId
      ? [
          sql`
            DELETE FROM budget_categories c
             WHERE c.user_id = ${userId} AND c.id = ${s.createdTargetId}::uuid
               AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.user_id = ${userId} AND t.category = c.name)
               AND NOT EXISTS (SELECT 1 FROM merchants m
                                WHERE m.user_id = ${userId}
                                  AND (m.category = c.name OR m.default_category = c.name OR c.name = ANY(m.shortlist)))
               AND NOT ${targetHasSplits}::boolean
          `,
        ]
      : []),
    sql`DELETE FROM budget_category_undo WHERE user_id = ${userId} AND id = ${undoId}::uuid`,
  ]);
  return { ok: true };
}
