import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { redirectUri } from "@/lib/plaid/api";
import { readsTransactions } from "@/lib/plaid/client";
import { accessSummary, tokenKeyConfigured } from "@/lib/plaid/credentials";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Settings → Bank connections: this scope's connections, their accounts and
 * what each line became lately. Session only; scoped on `userId` — a bank
 * connection feeds the household's data, so both people see and manage it.
 * Never returns an access token (they never leave the server).
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  if (!tokenKeyConfigured()) return NextResponse.json({ configured: false, items: [] });

  try {
    const [access, items, accounts, counts, investments] = await Promise.all([
      accessSummary(sql, userId),
      sql`
        SELECT i.id, i.institution_name, i.mode, i.status, i.status_detail, i.uses_own_keys,
               i.auto_refresh, i.refresh_requested_at, i.refresh_unsupported_at, i.refresh_detail, i.bank_updated_at,
               to_char(i.start_date, 'YYYY-MM-DD') AS start_date, i.last_synced_at, i.created_at,
               u.name AS connected_by_name,
               (u.id IS NOT NULL AND COALESCE(u.data_owner_id, u.id) = i.user_id) AS connector_in_scope
          FROM plaid_items i
          LEFT JOIN users u ON u.id = i.connected_by
         WHERE i.user_id = ${userId} AND i.removed_at IS NULL
         ORDER BY i.created_at ASC
      ` as unknown as Promise<Array<Record<string, unknown>>>,
      sql`
        SELECT pa.account_id, pa.plaid_item_id, pa.name, pa.official_name, pa.mask, pa.type, pa.subtype,
               pa.financial_account_id, pa.skip,
               (SELECT count(*)::int FROM email_events e
                 WHERE e.user_id = pa.user_id AND e.feed = 'plaid' AND e.status = 'received'
                   AND e.feed_account_id = pa.account_id) AS waiting
          FROM plaid_accounts pa
         WHERE pa.user_id = ${userId}
         ORDER BY pa.type ASC, pa.name ASC
      ` as unknown as Promise<Array<Record<string, unknown>>>,
      sql`
        SELECT feed_item_id, status, count(*)::int AS n
          FROM email_events
         WHERE user_id = ${userId} AND feed = 'plaid' AND created_at > now() - interval '30 days'
         GROUP BY feed_item_id, status
      ` as unknown as Promise<Array<{ feed_item_id: string; status: string; n: number }>>,
      // Holdings (014), on their own so this page still loads before that
      // migration runs: every connection then simply has no holdings state.
      (
        sql`
          SELECT id, investments_status, investments_detail, investments_synced_at, products
            FROM plaid_items WHERE user_id = ${userId} AND removed_at IS NULL
        ` as unknown as Promise<Array<Record<string, unknown>>>
      ).catch(() => [] as Array<Record<string, unknown>>),
    ]);
    const holdingsById = new Map(investments.map((r) => [String(r.id), r]));

    return NextResponse.json({
      configured: true,
      // Which keys this scope connects with; never a secret.
      access,
      // The return address Stash sends Plaid (PLAID_REDIRECT_URI): the exact
      // one a person must allow in their own Plaid Dashboard. Not derived from
      // the page's origin, which can be another host for the same deployment.
      redirectUri: redirectUri(),
      items: items.map((i) => ({
        id: i.id,
        institutionName: i.institution_name ?? "Bank",
        mode: i.mode,
        status: i.status,
        statusDetail: i.status_detail,
        startDate: i.start_date,
        lastSyncedAt: i.last_synced_at,
        createdAt: i.created_at,
        connectedByName: i.connected_by_name ?? null,
        connectorInScope: i.connector_in_scope === true,
        usesOwnKeys: i.uses_own_keys === true,
        // Checking the bank on a schedule (lib/plaid/refresh.ts).
        autoRefresh: i.auto_refresh !== false,
        refreshRequestedAt: i.refresh_requested_at ?? null,
        refreshUnsupported: i.refresh_unsupported_at != null,
        bankUpdatedAt: i.bank_updated_at ?? null,
        // A brokerage's holdings (lib/plaid/holdings.ts): null = never fetched.
        holdingsStatus: holdingsById.get(String(i.id))?.investments_status ?? null,
        holdingsDetail: holdingsById.get(String(i.id))?.investments_detail ?? null,
        holdingsSyncedAt: holdingsById.get(String(i.id))?.investments_synced_at ?? null,
        // False for a brokerage connected for investments only (017): no lines, no 15-minute check.
        readsTransactions: readsTransactions(holdingsById.get(String(i.id))?.products as string[] | null | undefined),
        counts: Object.fromEntries(counts.filter((c) => c.feed_item_id === i.id).map((c) => [c.status, c.n])),
        accounts: accounts
          .filter((a) => a.plaid_item_id === i.id)
          .map((a) => ({
            accountId: a.account_id,
            name: a.name ?? a.official_name ?? "Account",
            mask: a.mask,
            type: a.type,
            subtype: a.subtype,
            financialAccountId: a.financial_account_id,
            skip: a.skip === true,
            waiting: Number(a.waiting ?? 0),
          })),
      })),
    });
  } catch (err) {
    console.error("plaid: list failed", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ error: "Couldn't load bank connections. Has docs/migrations/011 been run?" }, { status: 500 });
  }
}
