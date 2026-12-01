import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import { loadFeedAccounts } from "@/lib/plaid/statementFeed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Accounts a bank connection feeds — Reconcile matches each against its feed
 * lines with no CSV upload (`/match` reads the lines itself). Session only,
 * scoped on `userId`.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  try {
    return NextResponse.json({ accounts: await loadFeedAccounts(sql, userId) });
  } catch (err) {
    // No bank-feed tables yet (database predates migration 011): no feed.
    console.error("Feed accounts GET error:", errorMessage(err));
    return NextResponse.json({ accounts: [] });
  }
}
