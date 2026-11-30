import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import { loadInvestments } from "@/lib/plaid/holdings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET — Net Worth's Investments section: every investment account a bank
 * connection feeds, its holdings, the day's change and gain against cost
 * basis (lib/plaid/holdings.ts). Session only, scoped on `userId`: a
 * brokerage feeds the household's net worth like any account. Reads what the
 * sync stored; never calls Plaid.
 *
 * `available: false` before migration 014 runs, so Net Worth just leaves the
 * section out.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  try {
    return NextResponse.json({ available: true, ...(await loadInvestments(sql, userId)) });
  } catch (err) {
    console.error("investments: load failed", errorMessage(err));
    return NextResponse.json({ available: false, accounts: [], connections: [], totals: null });
  }
}
