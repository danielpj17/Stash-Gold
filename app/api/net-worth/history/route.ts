import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import { loadNetWorthHistory } from "@/lib/netWorth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET — Net Worth Over Time: one point per day, the household's recorded
 * snapshots (migration 019) where they exist and a rebuild from statements,
 * bank-feed lines, logged entries and brokerage values between
 * (lib/netWorth/history.ts). Session only, scoped on `userId`. Never calls
 * Plaid. Before 019 runs it is the rebuild alone.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  try {
    return NextResponse.json(await loadNetWorthHistory(sql, userId));
  } catch (err) {
    console.error("net-worth: history failed", errorMessage(err));
    return NextResponse.json({ error: "Failed to load net worth history" }, { status: 502 });
  }
}
