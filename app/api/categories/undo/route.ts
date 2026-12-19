import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { NEEDS_MIGRATION_021, categoriesTableExists, loadCategoryState, undoDelete } from "@/lib/categoriesDb";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST { id } — puts back the delete-and-move `id` names (DELETE
 * /api/categories/[id] returned it). Session only, scoped on `userId`; an id
 * from another household finds nothing. See lib/categoriesDb.ts undoDelete.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "id is required" }, { status: 400 });

  try {
    if (!(await categoriesTableExists(sql))) return NextResponse.json({ error: NEEDS_MIGRATION_021 }, { status: 503 });
    const result = await undoDelete(sql, userId, id);
    if ("error" in result) return NextResponse.json({ error: result.error }, { status: 409 });
    return NextResponse.json(await loadCategoryState(sql, userId));
  } catch (err) {
    console.error("Category undo error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to undo" }, { status: 502 });
  }
}
