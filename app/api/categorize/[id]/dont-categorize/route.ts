import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { getDefaultAccountId } from "@/lib/accounts";
import { clearSplits } from "@/lib/splitsDb";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Don't categorize" — keep a purchase (or a deposit) out of the budget while
 * the account's balance still moves. POST `{}`; POST `{ undo: true }` reverses it.
 *
 * It becomes a TRANSFER to or from the external label "Other": an expense on
 * card A → transfer A → Other; money in → Other → A. That is the mirror of how
 * a Venmo payback is already recorded (Other → Venmo, Daniel's convention), so
 * paying for a friend on a card and their Venmo payback cancel out — neither
 * touches the budget, both balances move.
 *
 * Why not delete: the row is what tells the next email alert or bank-feed line
 * "already recorded". Delete an alert's row before its posted line arrives and
 * the feed adds it right back; this row matches it instead (alreadyRecorded
 * counts a transfer out of / into this account).
 *
 * Refused for a row matched in Reconcile: its claim is an 'Expenses' link, and
 * a transfer can't hold one. Reconcile's own Dismiss is for that case.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId } = ctx;
  const id = String((await context.params).id ?? "").trim();
  if (!id || id.length > 100) return NextResponse.json({ error: "id is required" }, { status: 400 });

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    // empty body: do it
  }

  try {
    const rows = (await sql`
      SELECT t.kind, t.account, t.transfer_from, t.transfer_to,
             EXISTS (SELECT 1 FROM reconciliation_claim_links c
                      WHERE c.user_id = t.user_id AND c.sheet_row_id = t.id) AS claimed,
             EXISTS (SELECT 1 FROM reconciliation_transfer_claim_links tc
                      WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id) AS transfer_claimed
        FROM transactions t
       WHERE t.user_id = ${userId} AND t.id = ${id}
    `) as Array<{
      kind: string;
      account: string | null;
      transfer_from: string | null;
      transfer_to: string | null;
      claimed: boolean;
      transfer_claimed: boolean;
    }>;
    const row = rows[0];
    if (!row) return NextResponse.json({ error: "Transaction not found" }, { status: 404 });

    if (body.undo === true) {
      // Back to the question it was: an expense (→ Other) or money in (Other →).
      const toOther = row.transfer_to === "Other";
      const fromOther = row.transfer_from === "Other";
      const account = toOther ? row.transfer_from : fromOther ? row.transfer_to : null;
      if (row.kind !== "transfer" || !account || (toOther && fromOther)) {
        return NextResponse.json({ error: "This isn't something that was kept out of the budget." }, { status: 422 });
      }
      if (row.transfer_claimed) {
        return NextResponse.json({ error: "It's already matched in Reconcile; change it there." }, { status: 422 });
      }
      await sql`
        UPDATE transactions
           SET kind = ${toOther ? "expense" : "income"},
               account = ${account},
               transfer_from = NULL,
               transfer_to = NULL,
               category = ${toOther ? null : "Income"},
               categorized_by = NULL,
               review_status = ${toOther ? "needs_review" : "confirmed"},
               reviewed_by = NULL,
               reviewed_at = NULL,
               updated_at = now()
         WHERE user_id = ${userId} AND id = ${id} AND kind = 'transfer'
      `;
      return NextResponse.json({ ok: true, undone: true });
    }

    if (row.kind !== "expense" && row.kind !== "income") {
      return NextResponse.json({ error: "Only a purchase or a deposit can be kept out of the budget." }, { status: 422 });
    }
    if (row.claimed) {
      return NextResponse.json(
        { error: "This is already matched to your statement in Reconcile. Use Reconcile to change it." },
        { status: 422 },
      );
    }
    const account = row.account ?? (await getDefaultAccountId(sql, userId));
    if (!account) return NextResponse.json({ error: "This entry has no account." }, { status: 422 });

    const out = row.kind === "expense";
    const updated = (await sql`
      UPDATE transactions
         SET kind = 'transfer',
             transfer_from = ${out ? account : "Other"},
             transfer_to = ${out ? "Other" : account},
             account = NULL,
             category = NULL,
             categorized_by = 'user',
             review_status = 'confirmed',
             reviewed_by = ${actorId}::uuid,
             reviewed_at = now(),
             updated_at = now()
       WHERE user_id = ${userId} AND id = ${id} AND kind = ${row.kind}
      RETURNING id
    `) as Array<{ id: string }>;
    if (!updated[0]) return NextResponse.json({ error: "It changed while saving. Reload and try again." }, { status: 409 });
    // A transfer has no category, so no split either (Undo brings it back unsplit).
    await clearSplits(sql, userId, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("dont-categorize failed", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ error: "Failed to save" }, { status: 502 });
  }
}
