import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { UUID_RE } from "@/lib/plaid/api";
import { PlaidApiError, removeItem } from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PATCH `{ mode: "shadow" | "live" }` — one bank connection's switch.
 * Going live never backfills: lines that arrived in shadow stay shadow
 * (each remembers `mode_at_receipt`), exactly like email sync.
 */
export async function PATCH(request: NextRequest, context: { params: { id: string } }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const id = String(context.params.id ?? "");
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "id is invalid" }, { status: 400 });
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const mode = body.mode;
  if (mode !== "shadow" && mode !== "live") {
    return NextResponse.json({ error: 'mode must be "shadow" or "live"' }, { status: 400 });
  }

  const rows = (await sql`
    UPDATE plaid_items SET mode = ${mode}
     WHERE user_id = ${userId} AND id = ${id}::uuid AND removed_at IS NULL
    RETURNING id
  `) as Array<{ id: string }>;
  if (!rows[0]) return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  return NextResponse.json({ ok: true, mode });
}

/**
 * DELETE — disconnect a bank. Tells Plaid to revoke the access token, then
 * forgets it. Deletes nothing else: every transaction it created stays, and
 * its lines stay in the activity log.
 */
export async function DELETE(_request: NextRequest, context: { params: { id: string } }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const id = String(context.params.id ?? "");
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "id is invalid" }, { status: 400 });

  const rows = (await sql`
    SELECT access_token_enc, uses_own_keys FROM plaid_items
     WHERE user_id = ${userId} AND id = ${id}::uuid AND removed_at IS NULL
  `) as Array<{ access_token_enc: string; uses_own_keys: boolean }>;
  if (!rows[0]) return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  // The keys that made it — even if this scope has since left the allow-list,
  // so revoking a connection at Plaid is always possible.
  const creds = await credentialsForItem(sql, userId, rows[0].uses_own_keys === true, { forRemoval: true });
  if (!creds) {
    return NextResponse.json(
      { error: "The Plaid keys this connection was made with are gone, so Stash can't tell Plaid to stop. Add them back, then disconnect." },
      { status: 409 },
    );
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(rows[0].access_token_enc);
  } catch {
    // PLAID_TOKEN_KEY changed without re-encrypting. Forgetting the row here
    // would leave the connection live at Plaid, so say what fixes it instead.
    return NextResponse.json(
      {
        error:
          "Stash can't read this connection's key — PLAID_TOKEN_KEY changed. Restore the old key, or re-encrypt " +
          "with scripts/rotate-plaid-token-key.mjs (docs/security.md), then try again.",
      },
      { status: 409 },
    );
  }
  try {
    await removeItem(creds, accessToken);
  } catch (err) {
    // Already gone at Plaid is fine. Anything else: say so, keep the row, so
    // the person can retry rather than leave a live token behind.
    const gone = err instanceof PlaidApiError && (err.errorCode === "ITEM_NOT_FOUND" || err.errorCode === "INVALID_ACCESS_TOKEN");
    if (!gone) {
      console.error("plaid: remove failed", err instanceof PlaidApiError ? err.errorCode : "unknown error");
      return NextResponse.json({ error: "Plaid didn't confirm the disconnect. Try again." }, { status: 502 });
    }
  }

  await sql`
    UPDATE plaid_items
       SET removed_at = now(), access_token_enc = '', sync_cursor = NULL
     WHERE user_id = ${userId} AND id = ${id}::uuid
  `;
  return NextResponse.json({ ok: true });
}
