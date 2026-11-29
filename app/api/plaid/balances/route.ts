import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { notConfigured } from "@/lib/plaid/api";
import { storeBalances } from "@/lib/plaid/balances";
import { getBalances, PlaidApiError } from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What each connected bank says its balances are (Settings → Bank
 * connections), fetched from Plaid now — and stored, like every sync does, as
 * the balance every page shows for those accounts (lib/plaid/balances.ts).
 * Session only, scoped on `userId`.
 *
 * Plaid's figure is as of its last update (usually within the day). A bank's
 * "current" includes posted activity only; "available" also subtracts
 * pending holds. Stash's balance is "current".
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
      const accounts = await getBalances(creds, decryptToken(item.access_token_enc));
      await storeBalances(sql, userId, accounts);
      for (const a of accounts) {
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
