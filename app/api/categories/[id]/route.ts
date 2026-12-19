import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import {
  activeCategories,
  categoryNameError,
  isCashFlowRole,
  isHexColor,
  nextCategoryColor,
  normalizeCategoryName,
  sameName,
  type BudgetCategory,
} from "@/lib/categories";
import {
  NEEDS_MIGRATION_021,
  categoryUsage,
  deleteCategory,
  loadCategoryState,
  renameCategory,
} from "@/lib/categoriesDb";
import { categoryInUse } from "@/lib/categoryUsage";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One budget category. Session only, scoped on `userId` (lib/categoriesDb.ts).
 *
 * GET    → what it's tied to: rows, split lines, merchant rules, budgets (the
 *          delete and archive previews).
 * PATCH  { name?, color?, tips?, gasHolds?, cashFlow?, archived? }. A rename
 *        rewrites every stored copy of the name in one transaction.
 * DELETE { moveTo?, newCategory?: { name, color? }, addBudget? } → moves
 *        everything tied to it to `moveTo` (an active category) or a new one,
 *        then deletes it. Required when rows, split lines or rules use it.
 *        Returns `undoId` for POST /api/categories/undo.
 */

type Ctx = { params: Promise<{ id: string }> };

async function find(sql: Parameters<typeof loadCategoryState>[0], userId: string, id: string) {
  const state = await loadCategoryState(sql, userId);
  return { state, cat: state.categories.find((c) => c.id === id) ?? null };
}

export async function GET(_request: NextRequest, context: Ctx) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const id = String((await context.params).id ?? "");
  try {
    const { cat } = await find(sql, userId, id);
    if (!cat) return NextResponse.json({ error: "Category not found" }, { status: 404 });
    return NextResponse.json(await categoryUsage(sql, userId, cat.name));
  } catch (err) {
    console.error("Category usage error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to look up the category" }, { status: 502 });
  }
}

function isLastActive(cat: BudgetCategory, all: BudgetCategory[]): boolean {
  return !cat.archived && activeCategories(all).length <= 1;
}

export async function PATCH(request: NextRequest, context: Ctx) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const id = String((await context.params).id ?? "");
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  try {
    const { state, cat } = await find(sql, userId, id);
    if (!state.editable) return NextResponse.json({ error: NEEDS_MIGRATION_021 }, { status: 503 });
    if (!cat) return NextResponse.json({ error: "Category not found" }, { status: 404 });

    if (body.color !== undefined && !isHexColor(body.color)) {
      return NextResponse.json({ error: "Pick a color" }, { status: 400 });
    }
    if (body.cashFlow !== undefined && !isCashFlowRole(body.cashFlow)) {
      return NextResponse.json({ error: "cashFlow must be spending, investing or none" }, { status: 400 });
    }
    for (const flag of ["tips", "gasHolds", "archived"] as const) {
      if (body[flag] !== undefined && typeof body[flag] !== "boolean") {
        return NextResponse.json({ error: `${flag} must be true or false` }, { status: 400 });
      }
    }
    if (body.archived === true && isLastActive(cat, state.categories)) {
      return NextResponse.json({ error: "Keep at least one category you can file into" }, { status: 400 });
    }

    if (body.name !== undefined) {
      const name = normalizeCategoryName(body.name);
      const nameError = categoryNameError(name, state.categories, cat.id);
      if (nameError) {
        const clash = state.categories.find((c) => c.id !== cat.id && sameName(c.name, name));
        return NextResponse.json(
          {
            error: clash
              ? `${nameError}. To combine them, delete ${cat.name} and move everything to ${clash.name}.`
              : nameError,
          },
          { status: clash ? 409 : 400 },
        );
      }
      if (name !== cat.name) await renameCategory(sql, userId, cat.id, cat.name, name);
    }

    const color = isHexColor(body.color) ? body.color : cat.color;
    const tips = typeof body.tips === "boolean" ? body.tips : cat.tips;
    const gasHolds = typeof body.gasHolds === "boolean" ? body.gasHolds : cat.gasHolds;
    const cashFlow = isCashFlowRole(body.cashFlow) ? body.cashFlow : cat.cashFlow;
    const archived = typeof body.archived === "boolean" ? body.archived : cat.archived;
    await sql`
      UPDATE budget_categories
         SET color = ${color}, tips = ${tips}, gas_holds = ${gasHolds}, cash_flow = ${cashFlow},
             archived_at = CASE
               WHEN ${archived} AND archived_at IS NULL THEN now()
               WHEN NOT ${archived} THEN NULL
               ELSE archived_at END
       WHERE user_id = ${userId} AND id = ${cat.id}::uuid
    `;
    return NextResponse.json(await loadCategoryState(sql, userId));
  } catch (err) {
    console.error("Category PATCH error:", errorMessage(err));
    if (/idx_budget_categories_name/.test(errorMessage(err))) {
      return NextResponse.json({ error: "You already have a category with that name" }, { status: 409 });
    }
    return NextResponse.json({ error: "Failed to save the category" }, { status: 502 });
  }
}

export async function DELETE(request: NextRequest, context: Ctx) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const id = String((await context.params).id ?? "");
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  try {
    const { state, cat } = await find(sql, userId, id);
    if (!state.editable) return NextResponse.json({ error: NEEDS_MIGRATION_021 }, { status: 503 });
    if (!cat) return NextResponse.json({ error: "Category not found" }, { status: 404 });
    if (isLastActive(cat, state.categories)) {
      return NextResponse.json({ error: "Keep at least one category you can file into" }, { status: 400 });
    }

    // Where everything goes: an active category, or a new one made now.
    let target: string | null = null;
    let createTarget: { name: string; color: string } | null = null;
    const raw = body.newCategory as { name?: unknown; color?: unknown } | undefined;
    if (raw && typeof raw === "object") {
      const name = normalizeCategoryName(raw.name);
      const nameError = categoryNameError(name, state.categories);
      if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });
      createTarget = { name, color: isHexColor(raw.color) ? raw.color : nextCategoryColor(state.categories) };
      target = name;
    } else if (typeof body.moveTo === "string" && body.moveTo.trim()) {
      const into = activeCategories(state.categories).find((c) => c.name === body.moveTo && c.id !== cat.id);
      if (!into) return NextResponse.json({ error: "Pick one of your other categories to move everything to" }, { status: 400 });
      target = into.name;
    }

    const usage = await categoryUsage(sql, userId, cat.name);
    const tied = categoryInUse(usage);
    if (tied && !target) {
      return NextResponse.json(
        { error: `${cat.name} is still in use. Pick where its transactions and rules should go.` },
        { status: 409 },
      );
    }

    const undoId = await deleteCategory(sql, userId, cat, {
      target: tied || (target && body.addBudget === true) ? target : null,
      createTarget: tied || body.addBudget === true ? createTarget : null,
      addBudget: body.addBudget === true,
    });
    return NextResponse.json({ ...(await loadCategoryState(sql, userId)), undoId });
  } catch (err) {
    console.error("Category DELETE error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to delete the category" }, { status: 502 });
  }
}
