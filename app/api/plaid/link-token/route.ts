import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { needsOwnKeys, notConfigured, plaidErrorResponse, redirectUri, UUID_RE, webhookUrl } from "@/lib/plaid/api";
import { createLinkToken, PlaidApiError, PRODUCT_REFUSED_CODES, type PlaidCreds } from "@/lib/plaid/client";
import { credentialsForItem, credentialsForNew } from "@/lib/plaid/credentials";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A short-lived Plaid Link token, which opens Plaid's own sign-in window in
 * the browser. The bank password goes to Plaid and the bank — never to Stash.
 *
 * Body: `{}` to connect a new bank, or `{ itemId }` (a plaid_items.id in this
 * scope) to sign in again to one that needs it ("update mode"). `{ itemId,
 * investments: true }` is update mode that also asks the person to share
 * holdings — for a brokerage connected for transactions whose holdings Plaid
 * refused for lack of consent (lib/plaid/holdings.ts).
 *
 * A new connection is `{}` (a bank: transactions, plus consent to read
 * holdings) or `{ kind: "brokerage" }` (investments only — a brokerage Plaid
 * has no transactions for). A Plaid account that can't ask for Investments
 * gets the bank one without that consent rather than an error.
 *
 * Plaid's end-user id is the PERSON (`actorId`): an opaque UUID, no personal data.
 *
 * Keys: a new connection uses the scope's own Plaid keys, else this
 * deployment's if the scope is allowed (lib/plaid/credentials.ts); update mode
 * uses whichever made that connection.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId } = ctx;
  const off = notConfigured();
  if (off) return off;

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    // empty body: a new connection
  }

  let accessToken: string | undefined;
  let creds: PlaidCreds | null;
  if (body.itemId !== undefined) {
    const itemId = String(body.itemId);
    if (!UUID_RE.test(itemId)) return NextResponse.json({ error: "itemId is invalid" }, { status: 400 });
    const rows = (await sql`
      SELECT access_token_enc, uses_own_keys FROM plaid_items
       WHERE user_id = ${userId} AND id = ${itemId}::uuid AND removed_at IS NULL
    `) as Array<{ access_token_enc: string; uses_own_keys: boolean }>;
    if (!rows[0]) return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    accessToken = decryptToken(rows[0].access_token_enc);
    creds = await credentialsForItem(sql, userId, rows[0].uses_own_keys === true);
  } else {
    creds = await credentialsForNew(sql, userId);
  }
  if (!creds) return needsOwnKeys();

  const kind = !accessToken && body.kind === "brokerage" ? "brokerage" : "bank";
  const input = {
    clientUserId: actorId,
    webhook: webhookUrl(request),
    redirectUri: redirectUri(),
    accessToken,
    additionalConsentedProducts: accessToken && body.investments === true ? ["investments"] : undefined,
    kind,
  } as const;
  try {
    let linkToken: string;
    try {
      linkToken = await createLinkToken(creds, input);
    } catch (err) {
      // A bank needs no holdings consent to connect: without Investments on
      // this Plaid account, connect it for transactions alone.
      const refused = err instanceof PlaidApiError && err.errorCode !== null && PRODUCT_REFUSED_CODES.has(err.errorCode);
      if (accessToken || kind !== "bank" || !refused) throw err;
      linkToken = await createLinkToken(creds, { ...input, investmentsConsent: false });
    }
    return NextResponse.json({ linkToken });
  } catch (err) {
    return plaidErrorResponse(err, "Couldn't start Plaid", { showPlaidMessage: true });
  }
}
