import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import type { Sql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Record their Venmo payments as Income" for the past (Rules → Money in).
 *
 * The switch itself (`money_in_as_income`, PATCH /api/merchants/[id]) only
 * decides NEW payments. This converts the ones already recorded, when the
 * person says so after switching:
 *
 *   toIncome: a payback (transfer "Other" → Venmo account) becomes Income on
 *             that account — what decideIncome would have written.
 *   back:     Income on the account becomes the payback again.
 *
 * Only rows made from a Venmo receipt or a Venmo feed line (the same test the
 * pipeline uses: parser 'venmo' OR parsed.venmo), so a deposit from a bank or
 * a hand-entered row under the same merchant never changes. A row matched in
 * Reconcile is left alone and counted: its claim is the other kind's link
 * (a transfer claim can't sit on Income, nor an expense claim on a transfer).
 * Amounts, dates, descriptions and the event link never change.
 *
 * GET ?toIncome=1|0 previews { count, claimed }; POST { toIncome } applies.
 */
async function load(sql: Sql, userId: string, id: string, toIncome: boolean) {
  return (await sql`
    SELECT t.id,
           CASE WHEN ${toIncome}::boolean
                THEN EXISTS (SELECT 1 FROM reconciliation_transfer_claim_links tc
                              WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id)
                ELSE EXISTS (SELECT 1 FROM reconciliation_claim_links c
                              WHERE c.user_id = t.user_id AND c.sheet_row_id = t.id)
           END AS claimed
      FROM transactions t
      JOIN email_events e ON e.user_id = t.user_id AND e.id = t.email_event_id
     WHERE t.user_id = ${userId} AND t.merchant_id = ${id}::uuid
       AND (e.parser_id = 'venmo' OR e.parsed->>'venmo' = 'true')
       AND (
         (${toIncome}::boolean AND t.kind = 'transfer' AND t.transfer_from = 'Other' AND t.transfer_to IS NOT NULL)
         OR (NOT ${toIncome}::boolean AND t.kind = 'income' AND t.account IS NOT NULL)
       )
  `) as Array<{ id: string; claimed: boolean }>;
}

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const id = String((await context.params).id ?? "");
  const toIncome = request.nextUrl.searchParams.get("toIncome") !== "0";
  try {
    const rows = await load(sql, userId, id, toIncome);
    const claimed = rows.filter((r) => r.claimed).length;
    return NextResponse.json({ count: rows.length - claimed, claimed });
  } catch (err) {
    console.error("venmo-income preview failed", errorMessage(err));
    return NextResponse.json({ error: "Failed to count" }, { status: 502 });
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId } = ctx;
  const id = String((await context.params).id ?? "");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body.toIncome !== "boolean") {
    return NextResponse.json({ error: "toIncome must be true or false" }, { status: 400 });
  }
  const toIncome = body.toIncome;

  try {
    const ids = (await load(sql, userId, id, toIncome)).filter((r) => !r.claimed).map((r) => r.id);
    if (ids.length === 0) return NextResponse.json({ updated: 0 });

    // Each WHERE repeats the row's current shape, so a row that changed since
    // the read is skipped rather than converted twice.
    const updated = toIncome
      ? ((await sql`
          UPDATE transactions
             SET kind = 'income',
                 account = transfer_to,
                 transfer_from = NULL,
                 transfer_to = NULL,
                 category = 'Income',
                 categorized_by = 'user',
                 review_status = 'confirmed',
                 reviewed_by = ${actorId}::uuid,
                 reviewed_at = now(),
                 updated_at = now()
           WHERE user_id = ${userId} AND merchant_id = ${id}::uuid AND id = ANY(${ids}::text[])
             AND kind = 'transfer' AND transfer_from = 'Other' AND transfer_to IS NOT NULL
          RETURNING id
        `) as Array<{ id: string }>)
      : ((await sql`
          UPDATE transactions
             SET kind = 'transfer',
                 transfer_from = 'Other',
                 transfer_to = account,
                 account = NULL,
                 category = NULL,
                 categorized_by = 'user',
                 review_status = 'confirmed',
                 reviewed_by = ${actorId}::uuid,
                 reviewed_at = now(),
                 updated_at = now()
           WHERE user_id = ${userId} AND merchant_id = ${id}::uuid AND id = ANY(${ids}::text[])
             AND kind = 'income' AND account IS NOT NULL
          RETURNING id
        `) as Array<{ id: string }>);
    return NextResponse.json({ updated: updated.length });
  } catch (err) {
    console.error("venmo-income convert failed", errorMessage(err));
    return NextResponse.json({ error: "Failed to save" }, { status: 502 });
  }
}
