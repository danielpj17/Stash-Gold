import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { notConfigured, UUID_RE } from "@/lib/plaid/api";
import { syncItem } from "@/lib/plaid/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The first sync of a busy account can process a few hundred lines.
export const maxDuration = 300;

/** POST — "Sync now". The webhook and the heartbeat do this on their own. */
export async function POST(_request: NextRequest, context: { params: { id: string } }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const off = notConfigured();
  if (off) return off;

  const id = String(context.params.id ?? "");
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "id is invalid" }, { status: 400 });

  const result = await syncItem(sql, userId, id);
  return NextResponse.json(result, { status: result.status === "error" ? 502 : 200 });
}
