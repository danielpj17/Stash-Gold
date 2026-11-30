import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { listAccounts } from "@/lib/accounts";
import { EMAIL_SYNC_CONFIG } from "@/lib/email/config";
import { parserOptions } from "@/lib/email/registry";
import { getEmailSyncSettings } from "@/lib/email/settings";
import { errorMessage } from "@/lib/logError";
import { loadBankBalances } from "@/lib/plaid/balances";
import { tokenKeyConfigured } from "@/lib/plaid/credentials";
import {
  emptyCoverage,
  emptyStats,
  tallyCoverage,
  tallyEvents,
  type CoverageRow,
  type EventCountRow,
} from "@/lib/syncStatus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const WINDOW_DAYS = 30;

/**
 * Sync status (/sync-status): what email alerts and the bank feed each caught
 * over the last 30 days, per account, plus each system's own health. Session
 * only, scoped on `userId` (the household's data). Reads event metadata and
 * the decision summary only — never `raw_text` / `raw_html` (invariant 8).
 */
export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  try {
    const [settings, allAccounts, eventRows, coverageRows, systemRows, connections, feedAccounts, recent, bankBalances] =
      await Promise.all([
        getEmailSyncSettings(sql, userId),
        listAccounts(sql, userId),
        // Events per account, source and outcome. A decided event names its
        // account in the decision summary; a bank-feed line still waiting for
        // its account pick names it through its Plaid account.
        sql`
          SELECT COALESCE(e.decision->'summary'->>'accountId', pa.financial_account_id::text) AS account_id,
                 (e.feed = 'plaid') IS TRUE AS is_feed,
                 e.status,
                 e.decision->>'wouldBe' AS would_be,
                 count(*)::int AS n,
                 max(e.received_at) AS last_at
            FROM email_events e
            LEFT JOIN plaid_accounts pa ON pa.user_id = e.user_id AND pa.account_id = e.feed_account_id
           WHERE e.user_id = ${userId}
             AND e.received_at > now() - make_interval(days => ${WINDOW_DAYS})
           GROUP BY 1, 2, 3, 4
        ` as unknown as Promise<EventCountRow[]>,
        // Every transaction in the window, and which sources reported it: an
        // event that created, matched or updated it (or, in shadow, would have).
        sql`
          WITH seen AS (
            SELECT COALESCE(e.transaction_id, e.decision->>'transactionId') AS tx_id,
                   bool_or(e.feed = 'plaid') AS by_plaid,
                   bool_or(e.feed IS NULL) AS by_email
              FROM email_events e
             WHERE e.user_id = ${userId}
               AND e.received_at > now() - make_interval(days => ${WINDOW_DAYS + 15})
               AND (e.status IN ('created', 'linked', 'followup', 'duplicate', 'followup_ignored_reconciled')
                    OR (e.status = 'shadow' AND e.decision->>'wouldBe' IN ('linked', 'followup', 'duplicate')))
               AND COALESCE(e.transaction_id, e.decision->>'transactionId') <> ''
             GROUP BY 1
          )
          SELECT t.account, t.transfer_from, t.transfer_to, t.occurred_at, t.source,
                 COALESCE(s.by_email, false) AS by_email,
                 COALESCE(s.by_plaid, false) AS by_plaid
            FROM transactions t
            LEFT JOIN seen s ON s.tx_id = t.id
           WHERE t.user_id = ${userId}
             AND t.duplicate_of IS NULL
             AND t.occurred_at > now() - make_interval(days => ${WINDOW_DAYS})
        ` as unknown as Promise<CoverageRow[]>,
        sql`
          SELECT count(*) FILTER (WHERE status IN ('unparsed', 'unauthenticated'))::int AS needs_a_look,
                 count(*) FILTER (WHERE status = 'unknown_account')::int AS unknown_account,
                 max(received_at) FILTER (WHERE feed IS NULL) AS last_email_at
            FROM email_events
           WHERE user_id = ${userId} AND received_at > now() - make_interval(days => ${WINDOW_DAYS})
        ` as unknown as Promise<Array<{ needs_a_look: number; unknown_account: number; last_email_at: string | null }>>,
        sql`
          SELECT i.id, i.institution_name, i.status, i.status_detail, i.mode, i.last_synced_at,
                 to_char(i.start_date, 'YYYY-MM-DD') AS start_date,
                 i.auto_refresh, i.refresh_requested_at, i.refresh_unsupported_at, i.bank_updated_at,
                 (SELECT count(*)::int FROM email_events e
                   WHERE e.user_id = i.user_id AND e.feed_item_id = i.id AND e.status = 'received') AS waiting
            FROM plaid_items i
           WHERE i.user_id = ${userId} AND i.removed_at IS NULL
           ORDER BY i.created_at ASC
        ` as unknown as Promise<
          Array<{
            id: string;
            institution_name: string | null;
            status: string;
            status_detail: string | null;
            mode: string;
            last_synced_at: string | null;
            start_date: string;
            auto_refresh: boolean;
            refresh_requested_at: string | null;
            refresh_unsupported_at: string | null;
            bank_updated_at: string | null;
            waiting: number;
          }>
        >,
        sql`
          SELECT pa.financial_account_id, pa.mask, pa.plaid_item_id, i.institution_name, i.status, i.mode,
                 i.last_synced_at, to_char(i.start_date, 'YYYY-MM-DD') AS start_date
            FROM plaid_accounts pa
            JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
           WHERE pa.user_id = ${userId} AND i.removed_at IS NULL AND NOT pa.skip
             AND pa.financial_account_id IS NOT NULL
        ` as unknown as Promise<
          Array<{
            financial_account_id: string;
            mask: string | null;
            plaid_item_id: string;
            institution_name: string | null;
            status: string;
            mode: string;
            last_synced_at: string | null;
            start_date: string;
          }>
        >,
        sql`
          SELECT e.id, (e.feed = 'plaid') IS TRUE AS is_feed, e.received_at, e.status, e.status_reason,
                 e.decision->>'wouldBe' AS would_be,
                 e.decision->'summary'->>'accountName' AS account_name,
                 e.decision->'summary'->>'merchantName' AS merchant_name,
                 (e.decision->'summary'->>'amountCents')::int AS amount_cents,
                 e.subject
            FROM email_events e
           WHERE e.user_id = ${userId}
           ORDER BY e.received_at DESC
           LIMIT 40
        ` as unknown as Promise<
          Array<{
            id: string;
            is_feed: boolean;
            received_at: string;
            status: string;
            status_reason: string | null;
            would_be: string | null;
            account_name: string | null;
            merchant_name: string | null;
            amount_cents: number | null;
            subject: string | null;
          }>
        >,
        loadBankBalances(sql, userId),
      ]);

    const accounts = allAccounts.filter((a) => !a.isDeleted);
    const ids = new Set(accounts.map((a) => a.id));
    const events = tallyEvents(eventRows);

    // Per account, the connection(s) that feed it. The earliest start day is
    // when the feed's coverage of that account begins.
    const feedsByAccount = new Map<string, typeof feedAccounts>();
    for (const f of feedAccounts) {
      const id = String(f.financial_account_id);
      feedsByAccount.set(id, [...(feedsByAccount.get(id) ?? []), f]);
    }
    const feedSince: Record<string, string> = {};
    for (const [id, feeds] of feedsByAccount) {
      feedSince[id] = feeds.map((f) => f.start_date).sort()[0];
    }
    const coverage = tallyCoverage(coverageRows, ids, feedSince);
    const labels = new Map(parserOptions().map((p) => [p.id, p.label]));

    const heartbeatAgeMinutes = settings.lastHeartbeatAt
      ? (Date.now() - Date.parse(settings.lastHeartbeatAt)) / 60_000
      : null;
    const system = systemRows[0];

    return NextResponse.json({
      windowDays: WINDOW_DAYS,
      email: {
        mode: settings.mode,
        lastHeartbeatAt: settings.lastHeartbeatAt,
        heartbeatStale:
          heartbeatAgeMinutes === null || heartbeatAgeMinutes > EMAIL_SYNC_CONFIG.heartbeatStaleMinutes,
        heartbeatError: settings.lastHeartbeatError,
        lastEmailAt: system?.last_email_at ?? null,
        needsALook: Number(system?.needs_a_look ?? 0),
        unknownAccount: Number(system?.unknown_account ?? 0),
        unassigned: events.unassigned.email,
      },
      plaid: {
        configured: tokenKeyConfigured(),
        connections: connections.map((c) => ({
          id: String(c.id),
          institution: c.institution_name,
          status: c.status,
          statusDetail: c.status_detail,
          mode: c.mode,
          lastSyncedAt: c.last_synced_at,
          startDate: c.start_date,
          waiting: Number(c.waiting ?? 0),
          // Checking the bank on a schedule (lib/plaid/refresh.ts).
          autoRefresh: c.auto_refresh !== false,
          refreshRequestedAt: c.refresh_requested_at,
          refreshUnsupported: c.refresh_unsupported_at !== null,
          bankUpdatedAt: c.bank_updated_at,
        })),
        unassigned: events.unassigned.plaid,
      },
      accounts: accounts.map((a) => {
        const feeds = feedsByAccount.get(a.id) ?? [];
        const tally = events.byAccount[a.id] ?? { email: emptyStats(), plaid: emptyStats() };
        return {
          id: a.id,
          name: a.name,
          kind: a.kind,
          email: {
            setUp: a.alertSource !== null,
            source: a.alertSource ? (labels.get(a.alertSource) ?? a.alertSource) : null,
            stats: tally.email,
          },
          plaid: {
            feeds: feeds.map((f) => ({
              institution: f.institution_name,
              mask: f.mask,
              status: f.status,
              mode: f.mode,
              lastSyncedAt: f.last_synced_at,
              startDate: f.start_date,
            })),
            stats: tally.plaid,
          },
          coverage: coverage[a.id] ?? emptyCoverage(),
          bankBalance: bankBalances[a.id] ?? null,
        };
      }),
      recent: recent.map((r) => ({
        id: String(r.id),
        source: r.is_feed ? "plaid" : "email",
        receivedAt: r.received_at,
        status: r.status,
        reason: r.status_reason,
        wouldBe: r.would_be,
        accountName: r.account_name,
        merchantName: r.merchant_name,
        amountCents: r.amount_cents,
        // Only for an email that never reached an account (a reader failure):
        // its subject is all there is to recognize it by.
        subject: r.account_name ? null : r.subject,
      })),
    });
  } catch (err) {
    console.error("sync-status GET error:", errorMessage(err));
    return NextResponse.json({ error: "Failed to load sync status" }, { status: 502 });
  }
}
