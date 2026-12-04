import type { Sql } from "@/lib/db";
import type { AccountRef, CandidateRow } from "@/lib/email/decide";
import { EMAIL_SYNC_CONFIG } from "@/lib/email/config";
import { merchantKey } from "@/lib/email/merchantKey";
import type { MerchantRule, MerchantMode } from "@/lib/email/rules";
import type { ParsedAlertKind } from "@/lib/email/types";

/**
 * Loads what decide() needs. Every query filters on the SCOPE (`userId`),
 * including the EXISTS subqueries (invariant 1).
 */

type AccountRow = {
  id: string;
  name: string;
  kind: string;
  is_default: boolean;
  alert_source: string | null;
  alert_last4: string | null;
  alert_forwarded_from: string | null;
  alert_unnumbered: boolean | null;
  payments_from_account_id: string | null;
  unattended_action: string | null;
  venmo_feed: boolean;
  feed_last4s: string[] | null;
};

/**
 * Live accounts, archived ones included: an archived card can still send an
 * alert, and silently dropping it would be worse than recording it.
 *
 * `venmo_feed`: a live Venmo bank-feed connection feeds this account — the
 * institution Plaid names, not a guess from line text — so it is a Venmo
 * account even with no Venmo email set up (decide.ts `isVenmoAccount`).
 *
 * `feed_last4s`: the last four the BANK reports (`plaid_accounts.mask`) for
 * each bank account a live connection feeds into this one. Only for naming
 * the other side of a transfer (decide.ts `hasLast4`) — an account made with
 * Add to Stash has no `alert_last4`. Alert routing still uses `alert_last4`
 * alone (accountResolution.ts).
 */
export async function loadAlertAccounts(sql: Sql, userId: string): Promise<AccountRef[]> {
  const rows = (await sql`
    SELECT fa.id, fa.name, fa.kind, fa.is_default, fa.alert_source, fa.alert_last4, fa.alert_forwarded_from,
           fa.alert_unnumbered, fa.payments_from_account_id, fa.unattended_action,
           EXISTS (
             SELECT 1
               FROM plaid_accounts pa
               JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
              WHERE pa.user_id = fa.user_id
                AND pa.financial_account_id = fa.id
                AND NOT pa.skip
                AND i.removed_at IS NULL
                AND i.institution_name ILIKE '%venmo%'
           ) AS venmo_feed,
           ARRAY(
             SELECT DISTINCT right(regexp_replace(pa.mask, '[^0-9]', '', 'g'), 4)
               FROM plaid_accounts pa
               JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
              WHERE pa.user_id = fa.user_id
                AND pa.financial_account_id = fa.id
                AND NOT pa.skip
                AND i.removed_at IS NULL
                AND length(regexp_replace(COALESCE(pa.mask, ''), '[^0-9]', '', 'g')) >= 4
           ) AS feed_last4s
      FROM financial_accounts fa
     WHERE fa.user_id = ${userId} AND fa.deleted_at IS NULL
     ORDER BY fa.sort_order ASC, fa.created_at ASC
  `) as AccountRow[];
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    kind: String(r.kind),
    isDefault: r.is_default === true,
    alertSource: r.alert_source,
    alertLast4: r.alert_last4,
    alertForwardedFrom: r.alert_forwarded_from,
    alertUnnumbered: r.alert_unnumbered === true,
    paymentsFrom: r.payments_from_account_id ? String(r.payments_from_account_id) : null,
    unattendedAction: r.unattended_action === "auto_guess" ? "auto_guess" : "keep_in_review",
    isVenmo: r.venmo_feed === true,
    feedLast4s: Array.isArray(r.feed_last4s) ? r.feed_last4s.map(String) : [],
  }));
}

type MerchantRow = {
  id: string;
  display_name: string;
  mode: string;
  category: string | null;
  shortlist: string[] | null;
  default_category: string | null;
  money_in_as_income?: boolean | null;
};

export function mapMerchant(row: MerchantRow): MerchantRule {
  const mode: MerchantMode =
    row.mode === "auto" || row.mode === "ask_shortlist" || row.mode === "skip" ? row.mode : "ask_all";
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    mode,
    category: row.category,
    shortlist: Array.isArray(row.shortlist) ? row.shortlist : [],
    defaultCategory: row.default_category,
    moneyInAsIncome: row.money_in_as_income === true,
  };
}

export async function loadMerchantByKey(
  sql: Sql,
  userId: string,
  key: string,
): Promise<MerchantRule | null> {
  if (!key) return null;
  // money_in_as_income (migration 018) is read through to_jsonb so this still
  // works on a database without 018: the key is absent and the switch is off.
  // Email ingest must never break on a migration not yet run.
  const rows = (await sql`
    SELECT m.id, m.display_name, m.mode, m.category, m.shortlist, m.default_category,
           COALESCE((to_jsonb(m) ->> 'money_in_as_income')::boolean, false) AS money_in_as_income
      FROM merchant_aliases a
      JOIN merchants m ON m.user_id = a.user_id AND m.id = a.merchant_id
     WHERE a.user_id = ${userId} AND a.normalized_key = ${key}
  `) as MerchantRow[];
  return rows[0] ? mapMerchant(rows[0]) : null;
}

type CandidateDbRow = {
  id: string;
  kind: string;
  occurred_at: string | Date;
  created_at: string | Date;
  amount: string | number;
  original_amount: string | number | null;
  category: string | null;
  review_status: string;
  source: string;
  account: string | null;
  transfer_from: string | null;
  transfer_to: string | null;
  is_pending: boolean;
  merchant_id: string | null;
  email_event_id: string | null;
  auto_merged: boolean;
  claimed: boolean;
  gmail_message_id: string | null;
  body_sha256: string | null;
  forwarded_for: string | null;
  event_kind: string | null;
  merchant_raw: string | null;
  feed_account_id: string | null;
};

function toIso(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function toCents(value: string | number | null | undefined): number {
  return Math.round(Number(value ?? 0) * 100);
}

/** Rows near `occurredAt` that any dedupe / follow-up rule might pair with. */
export async function loadCandidates(
  sql: Sql,
  userId: string,
  occurredAt: string,
): Promise<CandidateRow[]> {
  const before = EMAIL_SYNC_CONFIG.followupWindowDays + 1;
  const after = Math.max(EMAIL_SYNC_CONFIG.followupWindowDays, EMAIL_SYNC_CONFIG.manualMatchWindowDays) + 1;
  const rows = (await sql`
    SELECT t.id, t.kind, t.occurred_at, t.created_at, t.amount, t.original_amount,
           t.category, t.review_status, t.source, t.account, t.transfer_from, t.transfer_to,
           t.is_pending, t.merchant_id, t.email_event_id, t.auto_merged,
           (
             EXISTS (
               SELECT 1 FROM reconciliation_claim_links c
                WHERE c.user_id = t.user_id AND c.sheet_name = 'Expenses' AND c.sheet_row_id = t.id
             )
             OR EXISTS (
               SELECT 1 FROM reconciliation_transfer_claim_links tc
                WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id
             )
           ) AS claimed,
           e.gmail_message_id, e.body_sha256, e.forwarded_for,
           e.parsed->>'kind' AS event_kind,
           e.parsed->>'merchantRaw' AS merchant_raw,
           e.feed_account_id
      FROM transactions t
      LEFT JOIN email_events e ON e.user_id = t.user_id AND e.id = t.email_event_id
     WHERE t.user_id = ${userId}
       AND t.occurred_at >= ${occurredAt}::timestamptz - make_interval(days => ${before})
       AND t.occurred_at <= ${occurredAt}::timestamptz + make_interval(days => ${after})
     ORDER BY t.occurred_at ASC
     LIMIT 2000
  `) as CandidateDbRow[];

  return rows.map(mapCandidate);
}

/**
 * One row by id, in the candidate shape — the row a bank-feed line's earlier
 * version created, when it falls outside the date window (decide.ts
 * `feedSiblingId`). The same SELECT as loadCandidates.
 */
export async function loadCandidateById(sql: Sql, userId: string, id: string): Promise<CandidateRow | null> {
  const rows = (await sql`
    SELECT t.id, t.kind, t.occurred_at, t.created_at, t.amount, t.original_amount,
           t.category, t.review_status, t.source, t.account, t.transfer_from, t.transfer_to,
           t.is_pending, t.merchant_id, t.email_event_id, t.auto_merged,
           (
             EXISTS (
               SELECT 1 FROM reconciliation_claim_links c
                WHERE c.user_id = t.user_id AND c.sheet_name = 'Expenses' AND c.sheet_row_id = t.id
             )
             OR EXISTS (
               SELECT 1 FROM reconciliation_transfer_claim_links tc
                WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id
             )
           ) AS claimed,
           e.gmail_message_id, e.body_sha256, e.forwarded_for,
           e.parsed->>'kind' AS event_kind,
           e.parsed->>'merchantRaw' AS merchant_raw,
           e.feed_account_id
      FROM transactions t
      LEFT JOIN email_events e ON e.user_id = t.user_id AND e.id = t.email_event_id
     WHERE t.user_id = ${userId} AND t.id = ${id}
  `) as CandidateDbRow[];
  return rows[0] ? mapCandidate(rows[0]) : null;
}

function mapCandidate(r: CandidateDbRow): CandidateRow {
  return {
    id: String(r.id),
    kind: r.kind === "income" || r.kind === "transfer" ? r.kind : "expense",
    occurredAt: toIso(r.occurred_at),
    createdAt: toIso(r.created_at),
    amountCents: toCents(r.amount),
    originalAmountCents: r.original_amount === null ? null : toCents(r.original_amount),
    category: r.category,
    reviewStatus: r.review_status === "needs_review" ? "needs_review" : "confirmed",
    source:
      r.source === "shortcut" || r.source === "email" || r.source === "csv" ? r.source : "manual",
    account: r.account,
    transferFrom: r.transfer_from,
    transferTo: r.transfer_to,
    isPending: r.is_pending === true,
    merchantId: r.merchant_id,
    emailEventId: r.email_event_id,
    autoMerged: r.auto_merged === true,
    claimed: r.claimed === true,
    eventGmailMessageId: r.gmail_message_id,
    eventBodySha256: r.body_sha256,
    eventForwardedFor: r.forwarded_for,
    eventKind: (r.event_kind as ParsedAlertKind | null) ?? null,
    eventMerchantKey: r.merchant_raw ? merchantKey(r.merchant_raw) : null,
    eventFeedAccountId: r.feed_account_id ?? null,
  };
}

export async function loadScopeTimezone(sql: Sql, userId: string): Promise<string> {
  const rows = (await sql`SELECT timezone FROM users WHERE id = ${userId}`) as Array<{ timezone: string }>;
  return rows[0]?.timezone || "America/Denver";
}
