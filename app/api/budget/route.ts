import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import {
  migrateBudgetCategoryKeys,
  type MonthlyBudgets,
} from "@/lib/budgetCategoryMigration";
import { budgetKey, parseBudgetSave } from "@/lib/budgets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The whole store as it is kept: "1".."12" are 2026, other years "2027-01"
 * (lib/budgets.ts). Old category names are renamed on the way out and never
 * written back: a read that rewrote the store could undo a save made meanwhile.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  try {
    const rows = await sql`SELECT data FROM budget_store WHERE user_id = ${userId}`;
    const raw = rows[0]?.data ?? {};
    const base =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as MonthlyBudgets)
        : {};
    return NextResponse.json(migrateBudgetCategoryKeys(base));
  } catch (err) {
    console.error("Budget GET error:", errorMessage(err));
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load budget" },
      { status: 502 }
    );
  }
}

/**
 * Save one month. Merged into the stored row in one statement, so no other
 * month can be lost. `pin` goes under what's stored (it fills a gap, never
 * replaces) and the edit on top.
 */
export async function PATCH(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const save = parseBudgetSave(await request.json().catch(() => null));
  if (!save) {
    return NextResponse.json({ error: "Invalid budget data" }, { status: 400 });
  }
  const edit = JSON.stringify({ [budgetKey(save.month)]: save.budget });
  const pin = JSON.stringify(save.pin ? { [budgetKey(save.pin.month)]: save.pin.budget } : {});
  try {
    const rows = await sql`
      INSERT INTO budget_store (user_id, data)
      VALUES (${userId}::uuid, ${pin}::jsonb || ${edit}::jsonb)
      ON CONFLICT (user_id) DO UPDATE
        SET data = ${pin}::jsonb || budget_store.data || ${edit}::jsonb
      RETURNING data
    `;
    return NextResponse.json(migrateBudgetCategoryKeys(rows[0].data as MonthlyBudgets));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Budget PATCH error:", errorMessage(err));
    return NextResponse.json({ error: message }, { status: 502 });
  }
}

/**
 * How Stash saved before budgets had years: the entire store, from a page that
 * knows only one. Accepting it from a tab or installed app still running that
 * code would drop the other years, and file January 2027's edit under January
 * 2026. Refused; that page shows this message.
 */
export async function PUT() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  return NextResponse.json(
    { error: "Stash was updated. Reload to edit budgets." },
    { status: 409 }
  );
}
