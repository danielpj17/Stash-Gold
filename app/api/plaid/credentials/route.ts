import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { notConfigured, redirectUri } from "@/lib/plaid/api";
import { createLinkToken, PlaidApiError, type PlaidCreds } from "@/lib/plaid/client";
import { encryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Bring-your-own Plaid keys for this scope (lib/plaid/credentials.ts).
 * Session only; scoped on `userId` (both people in a household share them,
 * as they share the connections made with them).
 *
 *   PUT    { clientId, secret, env? }   check them with Plaid, then save (secret encrypted)
 *   DELETE                              forget them — only once no connection uses them
 *
 * The secret is never returned, never logged. Checking makes a Link token,
 * which creates nothing at Plaid and uses none of the Trial's connections; it
 * also catches a missing redirect URI or Transactions not being enabled.
 */

export async function PUT(request: NextRequest) {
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
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const secret = typeof body.secret === "string" ? body.secret.trim() : "";
  const env = body.env === "sandbox" ? "sandbox" : "production";
  if (!/^[A-Za-z0-9]{10,64}$/.test(clientId)) {
    return NextResponse.json({ error: "That doesn't look like a Plaid client ID." }, { status: 400 });
  }
  if (!/^[A-Za-z0-9]{10,100}$/.test(secret)) {
    return NextResponse.json({ error: "That doesn't look like a Plaid secret." }, { status: 400 });
  }

  // Keys from a DIFFERENT Plaid account would strand every connection made
  // with the current ones (an access token only works with its client_id).
  const inUse = (await sql`
    SELECT c.client_id,
           (SELECT count(*)::int FROM plaid_items i
             WHERE i.user_id = c.user_id AND i.uses_own_keys AND i.removed_at IS NULL) AS connections
      FROM plaid_credentials c
     WHERE c.user_id = ${userId}::uuid
  `) as Array<{ client_id: string; connections: number }>;
  if (inUse[0] && inUse[0].client_id !== clientId && inUse[0].connections > 0) {
    return NextResponse.json(
      { error: "These keys are from a different Plaid account. Disconnect the banks connected with your current keys first." },
      { status: 409 },
    );
  }

  const creds: PlaidCreds = { clientId, secret, env, source: "own" };
  const redirect = redirectUri();
  try {
    await createLinkToken(creds, { clientUserId: actorId, webhook: null, redirectUri: redirect });
  } catch (err) {
    const plaid = err instanceof PlaidApiError ? err : null;
    const code = plaid?.errorCode ?? null;
    // Code and request id only (Plaid support can look a request id up);
    // never the secret, never Plaid's message.
    console.error("plaid: key check failed", code ?? "unknown", plaid?.requestId ?? "");
    // Plaid's own sentence names the field it refused. Without it, every
    // INVALID_FIELD read as "the redirect URI" even when that was right.
    const said = plaid?.plaidMessage ? ` Plaid says: "${plaid.plaidMessage}"` : "";
    const aboutRedirect = !plaid?.plaidMessage || /redirect/i.test(plaid.plaidMessage);
    const message =
      code === "INVALID_API_KEYS"
        ? `Plaid didn't accept those keys. Use the client ID and the ${env === "production" ? "Production" : "Sandbox"} secret from Developers → Keys.${said}`
        : code === "INVALID_FIELD" && aboutRedirect
          ? `Plaid refused the redirect URI.${said} In your Plaid Dashboard, under Developers → API → Allowed redirect URIs, ` +
            `add exactly ${redirect ?? "this Stash's /plaid/oauth address"} and press Save, then try again.`
          : code === "INVALID_PRODUCT" || code === "PRODUCTS_NOT_SUPPORTED" || code === "PRODUCT_NOT_ENABLED"
            ? `Your Plaid account doesn't have Transactions enabled yet. Check that your Trial plan is approved in the Plaid Dashboard.${said}`
            : `Plaid couldn't check those keys${code ? ` (${code})` : ""}.${said || " Try again in a minute."}`;
    return NextResponse.json({ error: message, code }, { status: 400 });
  }

  await sql`
    INSERT INTO plaid_credentials (user_id, client_id, secret_enc, env, set_by)
    VALUES (${userId}::uuid, ${clientId}, ${encryptToken(secret)}, ${env}, ${actorId}::uuid)
    ON CONFLICT (user_id) DO UPDATE
      SET client_id = EXCLUDED.client_id,
          secret_enc = EXCLUDED.secret_enc,
          env = EXCLUDED.env,
          set_by = EXCLUDED.set_by,
          updated_at = now()
  `;
  return NextResponse.json({ ok: true, clientIdHint: `••••${clientId.slice(-4)}`, env });
}

export async function DELETE() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const rows = (await sql`
    SELECT count(*)::int AS n FROM plaid_items
     WHERE user_id = ${userId}::uuid AND uses_own_keys AND removed_at IS NULL
  `) as Array<{ n: number }>;
  if ((rows[0]?.n ?? 0) > 0) {
    return NextResponse.json(
      { error: "Banks are still connected with these keys. Disconnect them first — without the keys, Stash couldn't tell Plaid to stop." },
      { status: 409 },
    );
  }
  await sql`DELETE FROM plaid_credentials WHERE user_id = ${userId}::uuid`;
  return NextResponse.json({ ok: true });
}
