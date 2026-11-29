import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { notConfigured } from "@/lib/plaid/api";
import { getBalances, PlaidApiError } from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What each connected bank says its balances are, to compare with Stash's
 * (Settings → Bank connections). Fetched from Plaid on request and never
 * stored. Session only, scoped on `userId`.
 *
 * Plaid's figure is as of its last update (usually within the day). A bank's
 * "current" includes posted activity only; "available" also subtracts
 * pending holds — Stash's balance is the posted kind, so compare "current".
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const off = notConfigured();
  if (off) return off;

  const items = (await sql`
    SELECT id, access_token_enc, uses_own_keys FROM plaid_items
     WHERE user_id = ${userId} AND removed_at IS NULL AND access_token_enc <> ''
  `) as Array<{ id: string; access_token_enc: string; uses_own_keys: boolean }>;

  const balances: Record<string, { current: number | null; available: number | null; limit: number | null; currency: string | null }> = {};
  const failed: string[] = [];
  for (const item of items) {
    try {
      const creds = await credentialsForItem(sql, userId, item.uses_own_keys === true);
      if (!creds) {
        failed.push(String(item.id));
        continue;
      }
      for (const a of await getBalances(creds, decryptToken(item.access_token_enc))) {
        balances[a.account_id] = {
          current: a.balances?.current ?? null,
          available: a.balances?.available ?? null,
          limit: a.balances?.limit ?? null,
          currency: a.balances?.iso_currency_code ?? null,
        };
      }
    } catch (err) {
      console.error("plaid: balances failed", err instanceof PlaidApiError ? err.errorCode : "unknown error");
      failed.push(String(item.id));
    }
  }
  return NextResponse.json({ balances, failed, fetchedAt: new Date().toISOString() });
}
