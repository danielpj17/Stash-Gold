import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import { loadInvestments } from "@/lib/plaid/holdings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET — Net Worth's Investments section: every investment account a bank
 * connection feeds, its holdings, the day's change and gain against cost
 * basis (lib/plaid/holdings.ts). Session only, scoped on `userId`: a
 * brokerage feeds the household's net worth like any account. Never calls
 * Plaid.
 *
 * `?live=1` also prices the stocks and ETFs held from live quotes
 * (lib/quotes/), through the household's shared cache: Net Worth asks every
 * minute while it's open and the market is (or pre-market/after-hours
 * trading is going on). `live` in the answer says which, so the page knows
 * when to stop asking.
 *
 * `available: false` before migration 014 runs, so Net Worth just leaves the
 * section out.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const live = request.nextUrl.searchParams.get("live") === "1";

  try {
    return NextResponse.json({ available: true, ...(await loadInvestments(sql, userId, { live })) });
  } catch (err) {
    console.error("investments: load failed", errorMessage(err));
    return NextResponse.json({ available: false, accounts: [], connections: [], totals: null, live: null });
  }
}
