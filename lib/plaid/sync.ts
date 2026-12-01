import { createHash } from "crypto";
import type { Sql } from "@/lib/db";
import { processEvent } from "@/lib/email/pipeline";
import {
  LOGIN_REQUIRED_CODES,
  PlaidApiError,
  getItemError,
  readsTransactions,
  syncTransactions,
  type PlaidAccount,
} from "@/lib/plaid/client";
import { refreshBalances } from "@/lib/plaid/balances";
import { credentialsForItem } from "@/lib/plaid/credentials";
import { refreshHoldings } from "@/lib/plaid/holdings";
import { decryptToken } from "@/lib/plaid/tokenCrypto";
import type { PlaidTransaction } from "@/lib/plaid/toAlert";

/**
 * Pull a bank connection's new transactions from Plaid and run each POSTED one
 * through the email pipeline (docs/plaid-setup.md).
 *
 * Store, then process — the email-sync rule. Each line is written to
 * email_events first (`plaid:<transaction_id>`, `feed = 'plaid'`, the Plaid
 * transaction in raw_text), keyed (user_id, gmail_message_id), so a sync that
 * dies half-way loses nothing and a repeat stores nothing twice. The cursor is
 * saved only after its lines are stored.
 *
 * Every query filters on the scope `userId` (invariant 1). The one exception
 * is `requestSyncFromWebhook`, which can only FIND a connection by Plaid's
 * item_id — and what it then does is pull from Plaid with Stash's own secret,
 * so a forged webhook can make Stash ask Plaid for news but can never supply a
 * transaction.
 *
 * Pending lines ARE stored (an authorization, like a card alert), so a charge
 * no email announces reaches To categorize within hours. Plaid then:
 *   - REPLACES a pending line with a posted one naming it
 *     (`pending_transaction_id`) — the pipeline updates the same row;
 *   - MODIFIES a line — stored as `plaid:<id>@<cents>-<pending>`, which the
 *     pipeline treats as an update of `plaid:<id>`'s row;
 *   - REMOVES a pending line with no posted one — a cancelled hold:
 *     `cancelPendingLine` deletes the row that line itself created, if it
 *     is still pending and unreconciled.
 *
 * NEVER log a transaction or a Plaid response body.
 */

export type SyncResult = {
  status: "synced" | "busy" | "login_required" | "error";
  /** New lines stored. */
  stored: number;
  /** Lines processed (stored now or waiting from before). */
  processed: number;
  /** Removed lines Stash did nothing about (posted reversals, or already replaced). */
  removedIgnored: number;
  /** Pending lines Plaid dropped with no posted one: cancelled holds. */
  cancelled: number;
  detail?: string;
};

/** How long a sync may hold its item before another may take over. */
const LEASE_MINUTES = 5;
/** 250 lines a page; a backlog beyond this continues next time. */
const MAX_PAGES = 20;
/** Lines processed per run, to stay well inside a function's time limit. */
const MAX_PROCESS = 150;

/** What raw_text keeps: only the fields the mapper reads (no location, logos, ids of others). */
function storedLine(t: PlaidTransaction): PlaidTransaction {
  return {
    transaction_id: t.transaction_id,
    account_id: t.account_id,
    amount: t.amount,
    iso_currency_code: t.iso_currency_code ?? null,
    unofficial_currency_code: t.unofficial_currency_code ?? null,
    date: t.date,
    authorized_date: t.authorized_date ?? null,
    name: t.name ?? null,
    merchant_name: t.merchant_name ?? null,
    original_description: t.original_description ?? null,
    pending: t.pending === true,
    pending_transaction_id: t.pending_transaction_id ?? null,
    personal_finance_category: t.personal_finance_category
      ? { primary: t.personal_finance_category.primary ?? null, detailed: t.personal_finance_category.detailed ?? null }
      : null,
  };
}

export async function upsertPlaidAccounts(sql: Sql, userId: string, itemRowId: string, accounts: PlaidAccount[]) {
  for (const a of accounts) {
    await sql`
      INSERT INTO plaid_accounts (user_id, account_id, plaid_item_id, name, official_name, mask, type, subtype)
      VALUES (${userId}::uuid, ${a.account_id}, ${itemRowId}::uuid, ${a.name}, ${a.official_name}, ${a.mask}, ${a.type}, ${a.subtype})
      ON CONFLICT (user_id, account_id) DO UPDATE
        SET plaid_item_id = EXCLUDED.plaid_item_id,
            name = EXCLUDED.name,
            official_name = EXCLUDED.official_name,
            mask = EXCLUDED.mask,
            type = EXCLUDED.type,
            subtype = EXCLUDED.subtype,
            updated_at = now()
    `;
  }
}

/**
 * Process this scope's waiting bank-feed lines: for one connection, or for one
 * Plaid account (after a person picks its Stash account).
 */
export async function processWaitingLines(
  sql: Sql,
  userId: string,
  where: { itemRowId: string } | { plaidAccountId: string },
): Promise<number> {
  const rows = (
    "itemRowId" in where
      ? await sql`
          SELECT id FROM email_events
           WHERE user_id = ${userId} AND feed = 'plaid' AND status = 'received'
             AND feed_item_id = ${where.itemRowId}::uuid
           ORDER BY received_at ASC, gmail_message_id ASC
           LIMIT ${MAX_PROCESS}
        `
      : await sql`
          SELECT id FROM email_events
           WHERE user_id = ${userId} AND feed = 'plaid' AND status = 'received'
             AND feed_account_id = ${where.plaidAccountId}
           ORDER BY received_at ASC, gmail_message_id ASC
           LIMIT ${MAX_PROCESS}
        `
  ) as Array<{ id: string }>;
  let processed = 0;
  for (const row of rows) {
    const result = await processEvent(sql, userId, String(row.id));
    if (result.status !== "received") processed += 1;
  }
  return processed;
}

/** No usable keys for a connection: its own were removed, or its scope left the allow-list. */
class NoKeysError extends Error {}

async function fail(sql: Sql, userId: string, itemRowId: string, err: unknown): Promise<SyncResult> {
  const code = err instanceof PlaidApiError ? err.errorCode : null;
  const loginRequired = code !== null && LOGIN_REQUIRED_CODES.has(code);
  const detail =
    code ??
    (err instanceof NoKeysError
      ? "no_plaid_keys"
      : err instanceof Error && /PLAID_TOKEN_KEY|Unsupported state|unable to authenticate/i.test(err.message)
        ? "token_key_invalid"
        : "sync_failed");
  await sql`
    UPDATE plaid_items
       SET status = ${loginRequired ? "login_required" : "error"},
           status_detail = ${detail}
     WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
  `;
  console.error("plaid: sync failed", detail, err instanceof PlaidApiError ? err.requestId : "");
  return { status: loginRequired ? "login_required" : "error", stored: 0, processed: 0, removedIgnored: 0, cancelled: 0, detail };
}

type LeasedItem = {
  access_token_enc: string;
  uses_own_keys: boolean;
  sync_cursor: string | null;
  mode: string;
  start_date: string;
  institution_name: string | null;
  products: string[] | null;
};

/**
 * Take a connection's lease — only while the person who connected this bank
 * is still in this scope, so someone removed from the household stops feeding
 * it. One holder at a time is what stops two runs processing the same line.
 */
async function takeLease(sql: Sql, userId: string, itemRowId: string): Promise<LeasedItem | null> {
  const leased = (await sql`
    UPDATE plaid_items i
       SET sync_started_at = now()
      FROM users u
     WHERE i.user_id = ${userId} AND i.id = ${itemRowId}::uuid
       AND i.removed_at IS NULL
       AND u.id = i.connected_by
       AND COALESCE(u.data_owner_id, u.id) = i.user_id
       AND (i.sync_started_at IS NULL OR i.sync_started_at < now() - make_interval(mins => ${LEASE_MINUTES}))
    RETURNING i.access_token_enc, i.uses_own_keys, i.sync_cursor, i.mode, to_char(i.start_date, 'YYYY-MM-DD') AS start_date,
              i.institution_name, i.products
  `) as LeasedItem[];
  return leased[0] ?? null;
}

async function releaseLease(sql: Sql, userId: string, itemRowId: string): Promise<void> {
  await sql`UPDATE plaid_items SET sync_started_at = NULL WHERE user_id = ${userId} AND id = ${itemRowId}::uuid`;
}

/**
 * After a person picks the Stash account for a Plaid account: process its
 * waiting lines, under the connection's lease. Busy → a sync is running and
 * the lines are picked up by it or the next one.
 */
export async function processWaitingForAccount(sql: Sql, userId: string, plaidAccountId: string): Promise<number | "busy"> {
  const rows = (await sql`
    SELECT plaid_item_id FROM plaid_accounts WHERE user_id = ${userId} AND account_id = ${plaidAccountId}
  `) as Array<{ plaid_item_id: string }>;
  const itemRowId = rows[0] ? String(rows[0].plaid_item_id) : null;
  if (!itemRowId) return 0;
  if (!(await takeLease(sql, userId, itemRowId))) return "busy";
  try {
    return await processWaitingLines(sql, userId, { plaidAccountId });
  } finally {
    await releaseLease(sql, userId, itemRowId);
  }
}

export async function syncItem(sql: Sql, userId: string, itemRowId: string): Promise<SyncResult> {
  const item = await takeLease(sql, userId, itemRowId);
  if (!item) return { status: "busy", stored: 0, processed: 0, removedIgnored: 0, cancelled: 0 };
  try {
    return await syncLeased(sql, userId, itemRowId, item);
  } finally {
    await releaseLease(sql, userId, itemRowId);
  }
}

async function syncLeased(sql: Sql, userId: string, itemRowId: string, item: LeasedItem): Promise<SyncResult> {
  let stored = 0;
  let removedIgnored = 0;
  let removedIds: string[] = [];
  let replaced = new Set<string>();
  try {
    const creds = await credentialsForItem(sql, userId, item.uses_own_keys === true);
    if (!creds) throw new NoKeysError("no Plaid keys for this connection");
    const token = decryptToken(item.access_token_enc);

    // A brokerage connected for investments only: no transactions to page
    // through — its balances and holdings are the whole sync.
    if (!readsTransactions(item.products)) {
      await sql`
        UPDATE plaid_items SET last_synced_at = now(), status = 'ok', status_detail = NULL
         WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
      `;
      await refreshBalances(sql, userId, creds, token);
      await refreshHoldings(sql, userId, itemRowId, { creds });
      return { status: "synced", stored: 0, processed: 0, removedIgnored: 0, cancelled: 0 };
    }

    // Page through everything new. If the data changes mid-pagination, Plaid
    // says to restart from the cursor the loop began with.
    let added: PlaidTransaction[] = [];
    let modified: PlaidTransaction[] = [];
    let accounts: PlaidAccount[] = [];
    let cursor = item.sync_cursor;
    let hasMore = true;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      added = [];
      modified = [];
      removedIds = [];
      cursor = item.sync_cursor;
      hasMore = true;
      try {
        for (let page = 0; hasMore && page < MAX_PAGES; page += 1) {
          const res = await syncTransactions<PlaidTransaction>(creds, token, cursor);
          added.push(...(res.added ?? []));
          modified.push(...(res.modified ?? []));
          removedIds.push(...(res.removed ?? []).map((r) => r.transaction_id));
          if (res.accounts?.length) accounts = res.accounts;
          cursor = res.next_cursor;
          hasMore = res.has_more;
        }
        break;
      } catch (err) {
        if (err instanceof PlaidApiError && err.errorCode === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    if (accounts.length) await upsertPlaidAccounts(sql, userId, itemRowId, accounts);
    const itemAccounts = (await sql`
      SELECT account_id, COALESCE(name, official_name, '') AS name, mask, type FROM plaid_accounts
       WHERE user_id = ${userId} AND plaid_item_id = ${itemRowId}::uuid
    `) as Array<{ account_id: string; name: string; mask: string | null; type: string | null }>;
    const accountNames = new Map(itemAccounts.map((a) => [a.account_id, a.mask ? `${a.name} ••${a.mask}` : a.name]));
    // An investment account's activity — dividends, trades, contributions
    // seen from the brokerage's side — is never a budget event. Its balance
    // and holdings come through lib/plaid/holdings.ts instead.
    const investmentAccounts = new Set(itemAccounts.filter((a) => a.type === "investment").map((a) => a.account_id));

    // Store, then process. Lines dated before the connection's start day are
    // history Reconcile already covers. New lines first, then modifications
    // (an update of a line's own row — see the header).
    const modeAtReceipt = item.mode === "live" ? "live" : "shadow";
    replaced = new Set(added.map((t) => t.pending_transaction_id).filter((id): id is string => !!id));
    const lines = [
      ...added.map((t) => ({ t, gmailId: `plaid:${t.transaction_id}` })),
      ...modified.map((t) => ({
        t,
        gmailId: `plaid:${t.transaction_id}@${Math.round(Math.abs(t.amount) * 100)}-${t.pending ? 1 : 0}`,
      })),
    ];
    for (const { t, gmailId } of lines) {
      if (typeof t.date !== "string" || t.date < item.start_date) continue;
      if (investmentAccounts.has(t.account_id)) continue;
      const subject = `${item.institution_name ?? "Bank"} · ${accountNames.get(t.account_id) ?? "account"}`.slice(0, 200);
      const inserted = (await sql`
        INSERT INTO email_events (
          user_id, gmail_message_id, from_address, subject, received_at, raw_text, body_sha256,
          mode_at_receipt, status, feed, feed_item_id, feed_account_id
        )
        VALUES (
          ${userId}::uuid, ${gmailId}, 'plaid', ${subject}, now(), ${JSON.stringify(storedLine(t))},
          ${createHash("sha256").update(gmailId).digest("hex")},
          ${modeAtReceipt}, 'received', 'plaid', ${itemRowId}::uuid, ${t.account_id}
        )
        ON CONFLICT (user_id, gmail_message_id) DO NOTHING
        RETURNING id
      `) as Array<{ id: string }>;
      stored += inserted.length;
    }

    await sql`
      UPDATE plaid_items
         SET sync_cursor = ${cursor},
             last_synced_at = now(),
             status = 'ok',
             status_detail = NULL
       WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
    `;
    // The balances every page shows for these accounts (lib/plaid/balances.ts),
    // and a brokerage's holdings when due (lib/plaid/holdings.ts — a no-op
    // for a connection with no investment account). Neither fails the sync.
    await refreshBalances(sql, userId, creds, token);
    await refreshHoldings(sql, userId, itemRowId, { creds });
  } catch (err) {
    return fail(sql, userId, itemRowId, err);
  }

  // Still under the lease. A processing failure (the database) leaves lines
  // `received` for the next run.
  let processed = 0;
  let cancelled = 0;
  try {
    processed = await processWaitingLines(sql, userId, { itemRowId });
    // After the new lines, so a posted line has already updated its pending
    // row. A removed line with no replacement is a cancelled hold (or a rare
    // posted reversal, which cancelPendingLine leaves alone).
    for (const id of removedIds) {
      if (replaced.has(id)) continue;
      if (await cancelPendingLine(sql, userId, id)) cancelled += 1;
      else removedIgnored += 1;
    }
  } catch (err) {
    console.error("plaid: processing failed", err instanceof Error ? err.message : "unknown error");
  }
  return { status: "synced", stored, processed, removedIgnored, cancelled };
}

/**
 * Plaid dropped a line with nothing replacing it. If it was a PENDING line
 * that created its own row — still pending, not reconciled — that charge
 * never happened (a released hold): delete the row. A line that only matched
 * an alert's row leaves that row alone (the alert owns it), as does anything
 * reconciled or already posted. A line still waiting for an account pick, or
 * in shadow, is just marked so it never becomes anything.
 */
async function cancelPendingLine(sql: Sql, userId: string, plaidTransactionId: string): Promise<boolean> {
  const events = (await sql`
    SELECT id, status, transaction_id, (parsed->>'isPending') = 'true' AS was_pending
      FROM email_events
     WHERE user_id = ${userId} AND gmail_message_id = ${`plaid:${plaidTransactionId}`} AND feed = 'plaid'
  `) as Array<{ id: string; status: string; transaction_id: string | null; was_pending: boolean | null }>;
  const ev = events[0];
  if (!ev) return false;
  const markCancelled = () => sql`
    UPDATE email_events SET status = 'ignored', status_reason = 'plaid_pending_cancelled', processed_at = now()
     WHERE user_id = ${userId} AND id = ${ev.id}::uuid
  `;
  if (ev.status === "received" || (ev.status === "shadow" && ev.was_pending)) {
    await markCancelled();
    return true;
  }
  if (ev.status !== "created" || !ev.was_pending || !ev.transaction_id) return false;
  const deleted = (await sql`
    DELETE FROM transactions t
     WHERE t.user_id = ${userId} AND t.id = ${ev.transaction_id}
       AND t.email_event_id = ${ev.id}::uuid
       AND t.is_pending
       AND NOT EXISTS (SELECT 1 FROM reconciliation_claim_links c
                        WHERE c.user_id = t.user_id AND c.sheet_row_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM reconciliation_transfer_claim_links tc
                        WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id)
    RETURNING t.id
  `) as Array<{ id: string }>;
  if (deleted.length === 0) return false;
  await markCancelled();
  return true;
}

/** The heartbeat's safety net for a missed webhook: connections not synced lately. */
export async function syncStaleItems(sql: Sql, userId: string, opts = { olderThanHours: 6, max: 3 }): Promise<number> {
  const rows = (await sql`
    SELECT id FROM plaid_items
     WHERE user_id = ${userId} AND removed_at IS NULL AND status <> 'login_required'
       AND (last_synced_at IS NULL OR last_synced_at < now() - make_interval(hours => ${opts.olderThanHours}))
     ORDER BY last_synced_at ASC NULLS FIRST
     LIMIT ${opts.max}
  `) as Array<{ id: string }>;
  let synced = 0;
  for (const r of rows) {
    const res = await syncItem(sql, userId, String(r.id));
    if (res.status === "synced") synced += 1;
  }
  return synced;
}

/** Re-read a connection's error state from Plaid itself (never from a webhook's say-so). */
export async function refreshItemStatus(sql: Sql, userId: string, itemRowId: string): Promise<void> {
  const rows = (await sql`
    SELECT access_token_enc, uses_own_keys FROM plaid_items
     WHERE user_id = ${userId} AND id = ${itemRowId}::uuid AND removed_at IS NULL
  `) as Array<{ access_token_enc: string; uses_own_keys: boolean }>;
  if (!rows[0]) return;
  try {
    const creds = await credentialsForItem(sql, userId, rows[0].uses_own_keys === true);
    if (!creds) return;
    const code = await getItemError(creds, decryptToken(rows[0].access_token_enc));
    const status = code === null ? "ok" : LOGIN_REQUIRED_CODES.has(code) ? "login_required" : "error";
    await sql`
      UPDATE plaid_items SET status = ${status}, status_detail = ${code}
       WHERE user_id = ${userId} AND id = ${itemRowId}::uuid
    `;
  } catch (err) {
    console.error("plaid: status refresh failed", err instanceof PlaidApiError ? err.errorCode : "unknown error");
  }
}

/**
 * A webhook named Plaid's item_id. Find the connection (that id is the only
 * thing the request contributes), throttle, and act — by asking Plaid.
 */
export async function handleWebhookForItem(
  sql: Sql,
  plaidItemId: string,
  kind: "sync" | "status",
): Promise<number> {
  if (kind === "status") {
    const rows = (await sql`
      SELECT user_id, id FROM plaid_items WHERE item_id = ${plaidItemId} AND removed_at IS NULL
    `) as Array<{ user_id: string; id: string }>;
    for (const r of rows) await refreshItemStatus(sql, String(r.user_id), String(r.id));
    return rows.length;
  }
  // Throttled: a burst of webhooks (or a forged flood) costs one sync.
  const rows = (await sql`
    UPDATE plaid_items
       SET sync_requested_at = now()
     WHERE item_id = ${plaidItemId} AND removed_at IS NULL
       AND (sync_requested_at IS NULL OR sync_requested_at < now() - interval '30 seconds')
    RETURNING user_id, id
  `) as Array<{ user_id: string; id: string }>;
  for (const r of rows) await syncItem(sql, String(r.user_id), String(r.id));
  return rows.length;
}
