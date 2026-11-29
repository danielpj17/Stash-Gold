import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { UUID_RE } from "@/lib/plaid/api";
import { processWaitingForAccount } from "@/lib/plaid/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * PATCH — which Stash account a bank account feeds.
 *
 *   { financialAccountId: "<uuid>" }   record its lines into that account
 *   { skip: true }                     don't import it (e.g. an account you don't track)
 *   { financialAccountId: null }       undecided again: new lines wait
 *
 * `[id]` is Plaid's account_id. Lines that were waiting are processed now.
 */
export async function PATCH(request: NextRequest, context: { params: { id: string } }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const plaidAccountId = String(context.params.id ?? "").trim();
  if (!plaidAccountId || plaidAccountId.length > 200) {
    return NextResponse.json({ error: "id is invalid" }, { status: 400 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const skip = body.skip === true;
  let financialAccountId: string | null = null;
  if (!skip && body.financialAccountId !== null && body.financialAccountId !== undefined) {
    financialAccountId = String(body.financialAccountId);
    if (!UUID_RE.test(financialAccountId)) {
      return NextResponse.json({ error: "financialAccountId is invalid" }, { status: 400 });
    }
    // A live account in THIS scope — never an id from elsewhere.
    const owned = (await sql`
      SELECT 1 FROM financial_accounts
       WHERE user_id = ${userId} AND id = ${financialAccountId}::uuid AND deleted_at IS NULL
    `) as unknown[];
    if (owned.length === 0) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  const rows = (await sql`
    UPDATE plaid_accounts
       SET financial_account_id = ${financialAccountId}::uuid, skip = ${skip}, updated_at = now()
     WHERE user_id = ${userId} AND account_id = ${plaidAccountId}
    RETURNING account_id
  `) as Array<{ account_id: string }>;
  if (!rows[0]) return NextResponse.json({ error: "Bank account not found" }, { status: 404 });

  let processed: number | "busy" = 0;
  if (skip || financialAccountId) {
    try {
      processed = await processWaitingForAccount(sql, userId, plaidAccountId);
    } catch (err) {
      console.error("plaid: processing waiting lines failed", err instanceof Error ? err.message : "unknown error");
    }
  }
  return NextResponse.json({ ok: true, processed });
}
