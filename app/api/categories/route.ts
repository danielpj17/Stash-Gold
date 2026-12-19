import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import {
  MAX_CATEGORIES,
  categoryNameError,
  isCashFlowRole,
  isHexColor,
  nextCategoryColor,
  normalizeCategoryName,
} from "@/lib/categories";
import { NEEDS_MIGRATION_021, insertCategory, loadCategoryState, reorderCategories } from "@/lib/categoriesDb";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The household's budget categories (migration 021). Session only, scoped on
 * `userId` — a shared household edits one list, and nothing here can reach
 * another household's. See lib/categoriesDb.ts.
 *
 * GET   → { categories, editable }: archived included, in the household's
 *         order. The first read creates them.
 * POST  { name, color?, tips?, gasHolds?, cashFlow? } → adds one at the end.
 * PATCH { order: [...ids] } → the complete order, assigned in one statement.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  try {
    return NextResponse.json(await loadCategoryState(ctx.sql, ctx.userId));
  } catch (err) {
    console.error("Categories GET error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to load categories" }, { status: 502 });
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  try {
    const state = await loadCategoryState(sql, userId);
    if (!state.editable) return NextResponse.json({ error: NEEDS_MIGRATION_021 }, { status: 503 });
    if (state.categories.length >= MAX_CATEGORIES) {
      return NextResponse.json({ error: `A household can have ${MAX_CATEGORIES} categories at most` }, { status: 400 });
    }

    const name = normalizeCategoryName(body.name);
    const nameError = categoryNameError(name, state.categories);
    if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });
    if (body.cashFlow !== undefined && !isCashFlowRole(body.cashFlow)) {
      return NextResponse.json({ error: "cashFlow must be spending, investing or none" }, { status: 400 });
    }

    await insertCategory(sql, userId, {
      name,
      color: isHexColor(body.color) ? body.color : nextCategoryColor(state.categories),
      tips: body.tips === true,
      gasHolds: body.gasHolds === true,
      cashFlow: isCashFlowRole(body.cashFlow) ? body.cashFlow : "spending",
    });
    return NextResponse.json(await loadCategoryState(sql, userId), { status: 201 });
  } catch (err) {
    console.error("Categories POST error:", errorMessage(err));
    if (/idx_budget_categories_name/.test(errorMessage(err))) {
      return NextResponse.json({ error: "You already have a category with that name" }, { status: 409 });
    }
    return NextResponse.json({ error: "Failed to add the category" }, { status: 502 });
  }
}

export async function PATCH(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const body = (await request.json().catch(() => null)) as { order?: unknown } | null;
  if (!body || !Array.isArray(body.order)) {
    return NextResponse.json({ error: "order must be an array of category ids" }, { status: 400 });
  }
  const ids = body.order.map((id) => String(id ?? "").trim()).filter(Boolean);
  if (new Set(ids).size !== ids.length) {
    return NextResponse.json({ error: "order contains a duplicate id" }, { status: 400 });
  }

  try {
    const state = await loadCategoryState(sql, userId);
    if (!state.editable) return NextResponse.json({ error: NEEDS_MIGRATION_021 }, { status: 503 });
    const known = new Set(state.categories.map((c) => c.id));
    if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
      return NextResponse.json({ error: "Send every category once — reload and try again" }, { status: 409 });
    }
    await reorderCategories(sql, userId, ids);
    return NextResponse.json(await loadCategoryState(sql, userId));
  } catch (err) {
    console.error("Categories PATCH error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to save the order" }, { status: 502 });
  }
}
