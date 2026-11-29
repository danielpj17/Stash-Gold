import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { loadBankBalances } from "@/lib/plaid/balances";
import { loadStatementBalanceInputs } from "@/lib/statementBalances";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * What each account's uploaded statements say, for `computeAccountBalances`,
 * plus what each bank connection last said (`bankBalances`): an account a
 * connection feeds takes the bank's balance; one with statements takes its
 * balance from them. The budget never reads this. See "Balances" in the root
 * CLAUDE.md.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  try {
    const [inputs, bankBalances] = await Promise.all([
      loadStatementBalanceInputs(sql, userId),
      loadBankBalances(sql, userId),
    ]);
    return NextResponse.json({ ...inputs, bankBalances });
  } catch (err) {
    console.error("Statement balances GET error:", errorMessage(err));
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load statement balances" },
      { status: 502 },
    );
  }
}
