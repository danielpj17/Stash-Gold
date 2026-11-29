import { createHash } from "crypto";
import type { Sql } from "@/lib/db";
import { processEvent } from "@/lib/email/pipeline";
import {
  LOGIN_REQUIRED_CODES,
  PlaidApiError,
  getItemError,
  syncTransactions,
  type PlaidAccount,
} from "@/lib/plaid/client";
import { credentialsForItem } from "@/lib/plaid/credentials";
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
 * Pending lines are never stored: they change or disappear, and their posted
 * version arrives as a new line. Removed and modified lines are counted, not
 * applied (a posted line is rarely either).
 *
 * NEVER log a transaction or a Plaid response body.
 */

export type SyncResult = {
  status: "synced" | "busy" | "login_required" | "error";
  /** New lines stored. */
  stored: number;
  /** Lines processed (stored now or waiting from before). */
  processed: number;
  removedIgnored: number;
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
  return { status: loginRequired ? "login_required" : "error", stored: 0, processed: 0, removedIgnored: 0, detail };
}

type LeasedItem = {
  access_token_enc: string;
  uses_own_keys: boolean;
  sync_cursor: string | null;
  mode: string;
  start_date: string;
  institution_name: string | null;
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
              i.institution_name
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
  if (!item) return { status: "busy", stored: 0, processed: 0, removedIgnored: 0 };
  try {
    return await syncLeased(sql, userId, itemRowId, item);
  } finally {
    await releaseLease(sql, userId, itemRowId);
  }
}

async function syncLeased(sql: Sql, userId: string, itemRowId: string, item: LeasedItem): Promise<SyncResult> {
  let stored = 0;
  let removedIgnored = 0;
  try {
    const creds = await credentialsForItem(sql, userId, item.uses_own_keys === true);
    if (!creds) throw new NoKeysError("no Plaid keys for this connection");
    const token = decryptToken(item.access_token_enc);

    // Page through everything new. If the data changes mid-pagination, Plaid
    // says to restart from the cursor the loop began with.
    let added: PlaidTransaction[] = [];
    let accounts: PlaidAccount[] = [];
    let cursor = item.sync_cursor;
    let hasMore = true;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      added = [];
      removedIgnored = 0;
      cursor = item.sync_cursor;
      hasMore = true;
      try {
        for (let page = 0; hasMore && page < MAX_PAGES; page += 1) {
          const res = await syncTransactions<PlaidTransaction>(creds, token, cursor);
          added.push(...(res.added ?? []));
          removedIgnored += res.removed?.length ?? 0;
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
    const accountNames = new Map(
      (
        (await sql`
          SELECT account_id, COALESCE(name, official_name, '') AS name, mask FROM plaid_accounts
           WHERE user_id = ${userId} AND plaid_item_id = ${itemRowId}::uuid
        `) as Array<{ account_id: string; name: string; mask: string | null }>
      ).map((a) => [a.account_id, a.mask ? `${a.name} ••${a.mask}` : a.name]),
    );

    // Store, then process. Lines that posted before the connection's start
    // day are history Reconcile already covers; pending lines aren't final.
    const modeAtReceipt = item.mode === "live" ? "live" : "shadow";
    for (const t of added) {
      if (t.pending || typeof t.date !== "string" || t.date < item.start_date) continue;
      const gmailId = `plaid:${t.transaction_id}`;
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
  } catch (err) {
    return fail(sql, userId, itemRowId, err);
  }

  // Still under the lease. A processing failure (the database) leaves lines
  // `received` for the next run.
  let processed = 0;
  try {
    processed = await processWaitingLines(sql, userId, { itemRowId });
  } catch (err) {
    console.error("plaid: processing failed", err instanceof Error ? err.message : "unknown error");
  }
  return { status: "synced", stored, processed, removedIgnored };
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
