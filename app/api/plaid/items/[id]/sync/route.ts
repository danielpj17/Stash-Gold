import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { notConfigured, UUID_RE } from "@/lib/plaid/api";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { requestRefresh, type CheckOutcome } from "@/lib/plaid/refresh";
import { syncItem } from "@/lib/plaid/sync";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The first sync of a busy account can process a few hundred lines.
export const maxDuration = 300;

/**
 * POST — "Sync now". Two things: ask Plaid to check the bank right away
 * (/transactions/refresh; what it finds arrives minutes later through the
 * webhook), and pull whatever Plaid already has. The webhook and the
 * heartbeat do the second part on their own.
 */
export async function POST(_request: NextRequest, context: { params: { id: string } }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const off = notConfigured();
  if (off) return off;

  const id = String(context.params.id ?? "");
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "id is invalid" }, { status: 400 });

  let refreshed = false;
  let check: CheckOutcome | null = null;
  const rows = (await sql`
    SELECT access_token_enc, uses_own_keys FROM plaid_items
     WHERE user_id = ${userId} AND id = ${id}::uuid AND removed_at IS NULL AND access_token_enc <> ''
  `) as Array<{ access_token_enc: string; uses_own_keys: boolean }>;
  if (rows[0]) {
    // Not offered on every bank (Capital One credit cards) or plan; the sync
    // below still runs. requestRefresh records which, for Sync status.
    const creds = await credentialsForItem(sql, userId, rows[0].uses_own_keys === true);
    if (creds) {
      try {
        check = await requestRefresh(sql, userId, id, creds, decryptToken(rows[0].access_token_enc));
        refreshed = check === "asked";
      } catch {
        check = "failed"; // an unreadable token; the sync reports it
      }
    }
  }

  const result = await syncItem(sql, userId, id);
  return NextResponse.json(
    { ...result, refreshed, refreshUnsupported: check === "unsupported" },
    { status: result.status === "error" ? 502 : 200 },
  );
}
