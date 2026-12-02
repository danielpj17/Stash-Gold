import type { Sql } from "@/lib/db";
import { feedStatementLines, type FeedEventRow, type FeedStatementLine } from "@/lib/plaid/statementLines";

/**
 * The bank feed as Reconcile's statement (lib/plaid/statementLines.ts is the
 * pure half). Scoped on `userId` like every read (invariant 1).
 *
 * Reads individual fields of a stored Plaid line, never the stored line (or
 * any email body) itself — the same rule as every route: raw_text stays in
 * the database.
 */

/** Stash accounts a Plaid account is picked for, with what feeds them. */
export type FeedAccount = {
  accountId: string;
  institution: string | null;
  /** The earliest connection day: the feed's statement starts here. */
  since: string | null;
  /**
   * The bank connections (`plaid_items.id`) that feed it — what Reconcile's
   * sync button runs `/api/plaid/items/[id]/sync` on. A connection syncs
   * every account it feeds, not only this one.
   */
  itemIds: string[];
};

export async function loadFeedAccounts(sql: Sql, userId: string): Promise<FeedAccount[]> {
  const rows = (await sql`
    SELECT pa.financial_account_id::text AS account_id,
           MIN(i.institution_name) AS institution,
           to_char(MIN(i.start_date), 'YYYY-MM-DD') AS since,
           array_agg(DISTINCT i.id::text) AS item_ids
      FROM plaid_accounts pa
      JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
     WHERE pa.user_id = ${userId}
       AND pa.financial_account_id IS NOT NULL
       AND NOT pa.skip
       AND COALESCE(pa.type, '') <> 'investment'
       AND i.removed_at IS NULL
     GROUP BY pa.financial_account_id
  `) as Array<{ account_id: string; institution: string | null; since: string | null; item_ids: string[] | null }>;
  return rows.map((r) => ({
    accountId: String(r.account_id),
    institution: r.institution,
    since: r.since,
    itemIds: Array.isArray(r.item_ids) ? r.item_ids.map(String) : [],
  }));
}

/** Every posted bank-feed line on one Stash account, as statement lines. */
export async function loadFeedStatementLines(
  sql: Sql,
  userId: string,
  financialAccountId: string,
): Promise<FeedStatementLine[]> {
  if (!/^[0-9a-f-]{36}$/i.test(financialAccountId)) return [];
  const rows = (await sql`
    SELECT e.gmail_message_id, e.status, e.transaction_id, e.parsed,
           (e.raw_text::jsonb)->>'amount'                   AS raw_amount,
           (e.raw_text::jsonb)->>'date'                     AS raw_date,
           (e.raw_text::jsonb)->>'authorized_date'          AS raw_authorized_date,
           (e.raw_text::jsonb)->>'pending'                  AS raw_pending,
           (e.raw_text::jsonb)->>'iso_currency_code'        AS raw_currency,
           (e.raw_text::jsonb)->>'unofficial_currency_code' AS raw_unofficial_currency,
           (e.raw_text::jsonb)->>'name'                     AS raw_name,
           (e.raw_text::jsonb)->>'merchant_name'            AS raw_merchant_name,
           (e.raw_text::jsonb)->>'original_description'     AS raw_original_description
      FROM email_events e
      JOIN plaid_accounts pa ON pa.user_id = e.user_id AND pa.account_id = e.feed_account_id
     WHERE e.user_id = ${userId}
       AND e.feed = 'plaid'
       AND pa.financial_account_id = ${financialAccountId}::uuid
       AND NOT pa.skip
       AND COALESCE(pa.type, '') <> 'investment'
     ORDER BY e.created_at ASC, e.gmail_message_id ASC
  `) as FeedEventRow[];
  return feedStatementLines(rows);
}
