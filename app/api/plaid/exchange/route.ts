import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { loadScopeTimezone } from "@/lib/email/context";
import { localDate } from "@/lib/email/occurredAt";
import { needsOwnKeys, notConfigured, plaidErrorResponse } from "@/lib/plaid/api";
import { exchangePublicToken, getAccounts, getInstitutionName } from "@/lib/plaid/client";
import { credentialsForNew } from "@/lib/plaid/credentials";
import { syncItem, upsertPlaidAccounts } from "@/lib/plaid/sync";
import { encryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Plaid Link finished: trade its one-time public token for the connection's
 * access token, store it ENCRYPTED, and record its accounts.
 *
 * A new connection starts in SHADOW and records only lines that post from
 * today on (`start_date`). Its accounts start undecided: nothing is recorded
 * for one until a person picks the Stash account it feeds.
 *
 * Re-linking the same connection (Plaid's update mode returns the same item)
 * refreshes the stored token and keeps its mode, start day and picks.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId } = ctx;
  const off = notConfigured();
  if (off) return off;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const publicToken = typeof body.publicToken === "string" ? body.publicToken.trim() : "";
  if (!publicToken || publicToken.length > 300) {
    return NextResponse.json({ error: "publicToken is required" }, { status: 400 });
  }

  // The same keys the link token was made with (stable between the two
  // requests unless someone changed this scope's keys in between).
  const creds = await credentialsForNew(sql, userId);
  if (!creds) return needsOwnKeys();

  let itemRowId: string;
  let institutionName: string | null = null;
  try {
    const { accessToken, itemId } = await exchangePublicToken(creds, publicToken);
    const { accounts, institutionId, products } = await getAccounts(creds, accessToken);
    institutionName = institutionId ? await getInstitutionName(creds, institutionId) : null;
    const startDate = localDate(new Date().toISOString(), await loadScopeTimezone(sql, userId));

    const rows = (await sql`
      INSERT INTO plaid_items (
        user_id, item_id, access_token_enc, institution_id, institution_name, connected_by, start_date,
        uses_own_keys, products
      )
      VALUES (
        ${userId}::uuid, ${itemId}, ${encryptToken(accessToken)}, ${institutionId}, ${institutionName},
        ${actorId}::uuid, ${startDate}::date, ${creds.source === "own"}, ${products}::text[]
      )
      ON CONFLICT (user_id, item_id) DO UPDATE
        SET access_token_enc = EXCLUDED.access_token_enc,
            uses_own_keys = EXCLUDED.uses_own_keys,
            institution_name = COALESCE(EXCLUDED.institution_name, plaid_items.institution_name),
            products = COALESCE(EXCLUDED.products, plaid_items.products),
            status = 'ok',
            status_detail = NULL,
            removed_at = NULL
      RETURNING id
    `) as Array<{ id: string }>;
    itemRowId = String(rows[0].id);
    await upsertPlaidAccounts(sql, userId, itemRowId, accounts);
  } catch (err) {
    return plaidErrorResponse(err, "Couldn't finish connecting the bank");
  }

  // A first pull. Plaid usually needs a few minutes before the first lines
  // are ready; its webhook (or the heartbeat, or Sync now) brings them.
  const sync = await syncItem(sql, userId, itemRowId).catch(() => null);
  return NextResponse.json({ ok: true, itemId: itemRowId, institutionName, sync });
}
