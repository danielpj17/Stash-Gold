import type { Sql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";
import { refreshBalances } from "@/lib/plaid/balances";
import {
  getItemStatus,
  LOGIN_REQUIRED_CODES,
  PlaidApiError,
  REFRESH_UNSUPPORTED_CODES,
  readsTransactions,
  refreshTransactions,
  type PlaidCreds,
} from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { refreshHoldings } from "@/lib/plaid/holdings";
import { syncItem } from "@/lib/plaid/sync";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

/**
 * Checking each bank more often than Plaid's own schedule (1–4 times a day).
 *
 * The bank → Plaid step is the whole delay: once Plaid has a line, its
 * webhook reaches Stash in about a second. `/transactions/refresh` makes
 * Plaid check the bank now, and what it finds comes back through that
 * webhook. Two callers:
 *
 *   - the scheduler, `/api/plaid/tick` (GitHub Actions every 15 minutes), for
 *     every connection in every scope;
 *   - opening the app, `/api/plaid/refresh`, for the signed-in scope.
 *
 * Both claim connections through `claimDue`, an atomic per-connection
 * throttle (`refresh_requested_at`): however often either is called, a
 * connection is asked at most once per `REFRESH_EVERY_MINUTES` (Plaid allows
 * 2 a minute). A connection whose switch is off (`auto_refresh`, a paid plan
 * that bills each check) is never asked. A bank that refuses on-demand checks
 * (Capital One credit cards: PRODUCTS_NOT_SUPPORTED) is remembered and asked
 * again weekly; its balances and status are still refreshed.
 *
 * Each claimed connection also gets its balances (/accounts/get) and Plaid's
 * "last got data from the bank" time (/item/get) — every call free.
 */

export const REFRESH_EVERY_MINUTES = 14;
/** Opening the app re-checks a connection this stale (the scheduler covers the rest). */
export const REFRESH_ON_OPEN_MINUTES = 10;
export const UNSUPPORTED_RETRY_DAYS = 7;
/** A connection the webhook hasn't synced in this long is synced directly — the safety net. */
export const SAFETY_SYNC_HOURS = 3;

type Claimed = {
  user_id: string;
  id: string;
  access_token_enc: string;
  uses_own_keys: boolean;
  refresh_unsupported_at: string | Date | null;
  products: string[] | null;
};

/**
 * Atomically take the connections due a check. Only while the person who
 * connected the bank is still in that scope (the sync lease's rule), only
 * connections that are healthy and switched on. `userId` limits it to one
 * scope; without it this is the scheduler's cross-scope pass, which — like
 * the webhook — returns each row's own `user_id` for every query after it.
 */
async function claimDue(sql: Sql, opts: { userId?: string; minutes: number; max: number }): Promise<Claimed[]> {
  const scope = opts.userId ?? null;
  return (await sql`
    WITH due AS (
      SELECT i.user_id, i.id
        FROM plaid_items i
        JOIN users u ON u.id = i.connected_by
       WHERE i.removed_at IS NULL
         AND i.auto_refresh
         AND i.status = 'ok'
         AND i.access_token_enc <> ''
         AND COALESCE(u.data_owner_id, u.id) = i.user_id
         AND (${scope}::uuid IS NULL OR i.user_id = ${scope}::uuid)
         AND (i.refresh_requested_at IS NULL OR i.refresh_requested_at < now() - make_interval(mins => ${opts.minutes}))
       ORDER BY i.refresh_requested_at ASC NULLS FIRST
       LIMIT ${opts.max}
       FOR UPDATE OF i SKIP LOCKED
    )
    UPDATE plaid_items p
       SET refresh_requested_at = now()
      FROM due
     WHERE p.user_id = due.user_id AND p.id = due.id
    RETURNING p.user_id, p.id, p.access_token_enc, p.uses_own_keys, p.refresh_unsupported_at, p.products
  `) as Claimed[];
}

export type CheckOutcome = "asked" | "unsupported" | "skipped_unsupported" | "login_required" | "no_keys" | "failed";

/**
 * Ask Plaid to check one bank now, and record what the bank allows. Shared
 * with "Sync now". Never throws.
 */
export async function requestRefresh(
  sql: Sql,
  userId: string,
  itemRowId: string,
  creds: PlaidCreds,
  accessToken: string,
): Promise<CheckOutcome> {
  try {
    await refreshTransactions(creds, accessToken);
    await sql`
      UPDATE plaid_items SET refresh_unsupported_at = NULL, refresh_detail = NULL
       WHERE user_id = ${userId} AND id = ${itemRowId}::uuid AND refresh_unsupported_at IS NOT NULL
    `;
    return "asked";
  } catch (err) {
    const code = err instanceof PlaidApiError ? err.errorCode : null;
    if (code && REFRESH_UNSUPPORTED_CODES.has(code)) {
      await sql`
        UPDATE plaid_items SET refresh_unsupported_at = now(), refresh_detail = ${code}
         WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
      `.catch(() => undefined);
      return "unsupported";
    }
    if (code && LOGIN_REQUIRED_CODES.has(code)) {
      await sql`
        UPDATE plaid_items SET status = 'login_required', status_detail = ${code}
         WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
      `.catch(() => undefined);
      return "login_required";
    }
    console.error("plaid: refresh failed", code ?? "unknown error");
    return "failed";
  }
}

/** When Plaid last got data from the bank itself, for Sync status. Never throws. */
async function recordBankUpdate(sql: Sql, userId: string, itemRowId: string, creds: PlaidCreds, accessToken: string) {
  try {
    const status = await getItemStatus(creds, accessToken);
    const at = status.lastSuccessfulUpdate && !Number.isNaN(Date.parse(status.lastSuccessfulUpdate)) ? status.lastSuccessfulUpdate : null;
    if (at) {
      await sql`
        UPDATE plaid_items SET bank_updated_at = ${at}::timestamptz
         WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
      `;
    }
  } catch (err) {
    console.error("plaid: item status failed", err instanceof PlaidApiError ? err.errorCode : errorMessage(err));
  }
}

export type RefreshReport = { claimed: number; asked: number; unsupported: number; synced: number };

/**
 * Check every due connection (one scope, or all of them for the scheduler),
 * then sync any the webhook has left alone too long.
 */
export async function refreshDue(
  sql: Sql,
  opts: { userId?: string; minutes?: number; max?: number; safetySyncMax?: number } = {},
): Promise<RefreshReport> {
  const report: RefreshReport = { claimed: 0, asked: 0, unsupported: 0, synced: 0 };
  const claimed = await claimDue(sql, {
    userId: opts.userId,
    minutes: opts.minutes ?? REFRESH_EVERY_MINUTES,
    max: opts.max ?? 25,
  });
  report.claimed = claimed.length;

  for (const item of claimed) {
    const userId = String(item.user_id);
    const id = String(item.id);
    try {
      const creds = await credentialsForItem(sql, userId, item.uses_own_keys === true);
      if (!creds) continue;
      const token = decryptToken(item.access_token_enc);
      const refusedAt = item.refresh_unsupported_at ? Date.parse(String(item.refresh_unsupported_at)) : NaN;
      const recentlyRefused = Number.isFinite(refusedAt) && Date.now() - refusedAt < UNSUPPORTED_RETRY_DAYS * 86_400_000;
      // /transactions/refresh only means something with Transactions.
      if (!recentlyRefused && readsTransactions(item.products)) {
        const outcome = await requestRefresh(sql, userId, id, creds, token);
        if (outcome === "asked") report.asked += 1;
        if (outcome === "unsupported") report.unsupported += 1;
        if (outcome === "login_required") continue;
      }
      await refreshBalances(sql, userId, creds, token);
      await recordBankUpdate(sql, userId, id, creds, token);
      // A brokerage's holdings, hourly at most (its own throttle).
      await refreshHoldings(sql, userId, id, { creds });
    } catch (err) {
      console.error("plaid: scheduled check failed", errorMessage(err));
    }
  }

  // The safety net for a missed webhook: sync directly what hasn't been
  // synced lately (the sync's own lease keeps two runs apart).
  const scope = opts.userId ?? null;
  const stale = (await sql`
    SELECT user_id, id FROM plaid_items
     WHERE removed_at IS NULL AND status <> 'login_required'
       AND (${scope}::uuid IS NULL OR user_id = ${scope}::uuid)
       AND (last_synced_at IS NULL OR last_synced_at < now() - make_interval(hours => ${SAFETY_SYNC_HOURS}))
     ORDER BY last_synced_at ASC NULLS FIRST
     LIMIT ${opts.safetySyncMax ?? 3}
  `) as Array<{ user_id: string; id: string }>;
  for (const r of stale) {
    const res = await syncItem(sql, String(r.user_id), String(r.id));
    if (res.status === "synced") report.synced += 1;
  }
  return report;
}
