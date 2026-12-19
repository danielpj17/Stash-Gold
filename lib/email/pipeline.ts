import { createHash } from "crypto";
import type { Sql } from "@/lib/db";
import { getDefaultAccountId } from "@/lib/accounts";
import { resolveAccount } from "@/lib/email/accountResolution";
import { applyPlan, finishEvent } from "@/lib/email/apply";
import { loadAlertAccounts, loadCandidateById, loadCandidates, loadMerchantByKey, loadScopeTimezone } from "@/lib/email/context";
import { decide, isVenmoAccount, type Plan } from "@/lib/email/decide";
import { checkDkim } from "@/lib/email/dkim";
import { matchIgnoreList } from "@/lib/email/ignoreList";
import { displayNameFromRaw, merchantKey } from "@/lib/email/merchantKey";
import { normalizeEmail } from "@/lib/email/normalize";
import { resolveAlertOccurredAt } from "@/lib/email/occurredAt";
import { MAX_PARTS, partId, partOf } from "@/lib/email/parts";
import { parserForSender } from "@/lib/email/registry";
import { getEmailSyncSettings, normalizeCounterparty } from "@/lib/email/settings";
import type { EmailPayload, ParsedAlert, ParseResult } from "@/lib/email/types";
import { isParsedAlert } from "@/lib/email/types";
import type { AccountRef } from "@/lib/email/decide";
import type { MerchantRule } from "@/lib/email/rules";
import { PLAID_MAPPER_VERSION, plaidToAlert, type PlaidTransaction } from "@/lib/plaid/toAlert";
import { notifyNeedsReview } from "@/lib/push";
import { bodiesPurged } from "@/lib/retention";
import { activeCategoryNames, emailCategoryConfig } from "@/lib/categories";
import { loadCategories } from "@/lib/categoriesDb";

/**
 * Steps 3–10 of the ingest pipeline (plan §3) for ONE stored event.
 *
 * Shared by the ingest route, the Re-read button and the unknown-account
 * "assign and re-process" flow, so all three behave identically.
 *
 * Failure semantics (plan §5.2):
 *   - A parser bug never escapes: a throw becomes `unparsed` with `error` set.
 *   - Only infrastructure errors (the database) propagate, leaving the event
 *     in `received` so the poller's retry re-processes it (C14).
 *   - A push failure is logged and never fails the request.
 *
 * NEVER log request bodies or email text here: it would put bank email into
 * the Vercel logs.
 */

export type ProcessResult = {
  status: string;
  reason: string | null;
  transactionId: string | null;
};

type EventRow = {
  id: string;
  gmail_message_id: string;
  from_address: string;
  to_address: string | null;
  forwarded_for: string | null;
  subject: string | null;
  received_at: string | Date;
  auth_results: string | null;
  arc_auth_results: string | null;
  raw_text: string | null;
  raw_html: string | null;
  body_sha256: string;
  truncated: boolean;
  mode_at_receipt: string;
  /** 'plaid' for a bank-feed line (migration 011); null for an email. */
  feed: string | null;
  feed_account_id: string | null;
};

export function bodySha256(plainBody: string, htmlBody: string): string {
  return createHash("sha256").update(plainBody).update("\u0000").update(htmlBody).digest("hex");
}

/** Validate what a parser returned before anything trusts it. */
function sanitizeAlert(result: ParsedAlert): ParsedAlert | null {
  if (!Number.isSafeInteger(result.amountCents) || result.amountCents <= 0) return null;
  if (typeof result.merchantRaw !== "string" || !result.merchantRaw.trim()) return null;
  const last4 = result.accountHint?.last4;
  if (last4 !== undefined && !/^\d{4}$/.test(last4)) return null;
  return { ...result, merchantRaw: result.merchantRaw.trim(), accountHint: result.accountHint ?? {} };
}

function toIso(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export async function loadEventEmail(sql: Sql, userId: string, eventId: string) {
  const rows = (await sql`
    SELECT id, gmail_message_id, from_address, to_address, forwarded_for, subject, received_at,
           auth_results, arc_auth_results, raw_text, raw_html, body_sha256, truncated, mode_at_receipt,
           feed, feed_account_id
      FROM email_events
     WHERE user_id = ${userId} AND id = ${eventId}::uuid
  `) as EventRow[];
  const ev = rows[0];
  if (!ev) return null;
  const payload: EmailPayload = {
    gmailMessageId: ev.gmail_message_id,
    rfc822MessageId: null,
    from: ev.from_address,
    to: ev.to_address,
    subject: ev.subject ?? "",
    date: toIso(ev.received_at),
    plainBody: ev.raw_text ?? "",
    htmlBody: ev.raw_html ?? "",
    truncated: ev.truncated,
    headers: {
      deliveredTo: null,
      xForwardedFor: ev.forwarded_for,
      xForwardedTo: null,
      authenticationResults: ev.auth_results,
      arcAuthenticationResults: ev.arc_auth_results,
    },
    pollerVersion: null,
  };
  return { ev, email: normalizeEmail(payload) };
}

/**
 * One email that holds several separate items (a posted-activity summary):
 * store each as its own event — a full copy, `<gmail id>#k` (lib/email/parts.ts)
 * — and run each through this same pipeline, where the parser reads only its
 * part. Everything downstream is one-transaction-per-event, so this is what
 * keeps dedupe, Re-read and a status per item working unchanged.
 *
 * Idempotent: copies are keyed (user_id, gmail_message_id), and only parts
 * still `received` are processed, so a retry after a crash finishes the rest.
 * The whole email is marked done LAST, for the same reason.
 */
async function splitIntoParts(
  sql: Sql,
  userId: string,
  ev: EventRow,
  parts: number,
  parserMeta: { parserId: string; parserVersion: number },
  finish: (status: string, reason: string | null, extra?: Parameters<typeof finishEvent>[3]) => Promise<ProcessResult>,
): Promise<ProcessResult> {
  if (!Number.isSafeInteger(parts) || parts < 2 || parts > MAX_PARTS || partOf(ev.gmail_message_id) !== null) {
    return finish("unparsed", "invalid_split", { status: "unparsed", ...parserMeta });
  }
  const ids = Array.from({ length: parts }, (_, i) => partId(ev.gmail_message_id, i + 1));
  await sql`
    INSERT INTO email_events (
      user_id, gmail_message_id, rfc822_message_id, from_address, to_address, forwarded_for, subject,
      received_at, auth_results, arc_auth_results, raw_text, raw_html, body_sha256, truncated,
      mode_at_receipt, status
    )
    SELECT e.user_id, p.gmail_id, e.rfc822_message_id, e.from_address, e.to_address, e.forwarded_for, e.subject,
           e.received_at, e.auth_results, e.arc_auth_results, e.raw_text, e.raw_html,
           -- Distinct per part: an identical body means "the same email again".
           encode(sha256(convert_to(e.body_sha256 || p.gmail_id, 'UTF8')), 'hex'), e.truncated,
           e.mode_at_receipt, 'received'
      FROM email_events e
      CROSS JOIN unnest(${ids}::text[]) AS p(gmail_id)
     WHERE e.user_id = ${userId} AND e.id = ${ev.id}::uuid
    ON CONFLICT (user_id, gmail_message_id) DO NOTHING
  `;
  const children = (await sql`
    SELECT id, gmail_message_id, status FROM email_events
     WHERE user_id = ${userId} AND gmail_message_id = ANY(${ids}::text[])
  `) as Array<{ id: string; gmail_message_id: string; status: string }>;
  children.sort((a, b) => (partOf(a.gmail_message_id) ?? 0) - (partOf(b.gmail_message_id) ?? 0));
  for (const child of children) {
    if (child.status === "received") await processEvent(sql, userId, child.id);
  }
  return finish("ignored", "split_into_parts", { status: "ignored", ...parserMeta, decision: { parts } });
}

export async function processEvent(sql: Sql, userId: string, eventId: string): Promise<ProcessResult> {
  const loaded = await loadEventEmail(sql, userId, eventId);
  if (!loaded) return { status: "missing", reason: "event_not_found", transactionId: null };
  const { ev, email } = loaded;

  // Past the retention window the bodies are gone (lib/retention.ts), and
  // re-parsing nothing would overwrite a real outcome with `unparsed`, or
  // throw on a bank-feed line. A purged event keeps the status it has.
  if (bodiesPurged(ev)) return { status: "purged", reason: "past_retention", transactionId: null };

  const finish = async (
    status: string,
    reason: string | null,
    extra: Parameters<typeof finishEvent>[3] = { status },
  ): Promise<ProcessResult> => {
    await finishEvent(sql, userId, eventId, { ...extra, status, reason });
    return { status, reason, transactionId: null };
  };

  // A bank-feed line is not an email: no ignore list, parser or DKIM. The
  // `feed` column is only ever set by the server's own Plaid sync.
  if (ev.feed === "plaid") return processFeedEvent(sql, userId, ev, finish);

  // 3a. Expected non-transaction mail (Gmail forwarding confirmations, Apps
  //     Script failure notices, Google account notices).
  const ignored = matchIgnoreList(email);
  if (ignored) {
    if (ignored.raisesWarning) {
      await sql`
        INSERT INTO email_sync_settings (user_id, last_poller_failure_at)
        VALUES (${userId}::uuid, now())
        ON CONFLICT (user_id) DO UPDATE SET last_poller_failure_at = now(), updated_at = now()
      `;
    }
    return finish("ignored", ignored.reason);
  }

  // 3b. Route to a parser.
  const parser = parserForSender(email);
  if (!parser) return finish("unparsed", "no_parser");

  // 4. Authenticate before reading a single field from the body.
  if (parser.requireDkim !== false) {
    const verdict = checkDkim(email.authResults, email.arcAuthResults, parser.dkimDomains);
    if (!verdict.pass) {
      return finish("unauthenticated", verdict.reason, {
        status: "unauthenticated",
        parserId: parser.id,
        parserVersion: parser.version,
      });
    }
  }

  // 5. Parse. A throw is a parser bug: record it, never 5xx (a 5xx would make
  //    the poller retry a deterministic failure every minute for a week).
  let result: ParseResult;
  try {
    result = parser.parse(email);
  } catch (err) {
    return finish("unparsed", "parser_threw", {
      status: "unparsed",
      parserId: parser.id,
      parserVersion: parser.version,
      error: err instanceof Error ? err.message.slice(0, 500) : "parser threw",
    });
  }
  const parserMeta = { parserId: parser.id, parserVersion: parser.version };
  if ("split" in result) return splitIntoParts(sql, userId, ev, result.split, parserMeta, finish);
  if ("unparsed" in result) {
    return finish("unparsed", result.unparsed, { status: "unparsed", ...parserMeta });
  }
  if ("ignore" in result) {
    return finish("ignored", result.ignore, {
      status: "ignored",
      ...parserMeta,
      parsed: result.kind ? { kind: result.kind } : undefined,
    });
  }
  const alert = isParsedAlert(result) ? sanitizeAlert(result) : null;
  if (!alert) return finish("unparsed", "invalid_parse", { status: "unparsed", ...parserMeta, parsed: result });

  // 6. Account.
  const accounts = await loadAlertAccounts(sql, userId);
  const resolved = resolveAccount(parser, alert, email, accounts);
  if (!resolved.account) {
    return finish("unknown_account", resolved.reason, {
      status: "unknown_account",
      ...parserMeta,
      parsed: alert,
      decision: { accountKey: resolved.key, parserId: parser.id },
    });
  }

  return decideAndApply(sql, userId, {
    ev,
    alert,
    account: resolved.account,
    accounts,
    source: { id: parser.id, accountKey: parser.accountKey },
    parserMeta,
    forwardedFor: email.forwardedFor,
    receivedAt: email.receivedAt,
    sourceLive: null,
  });
}

/**
 * Steps 7–10 for one alert whose account is known: context, decide (pure),
 * apply — or, in shadow, store the plan — and notify. Shared by email alerts
 * and bank-feed lines, so both are held to exactly the same rules.
 */
async function decideAndApply(
  sql: Sql,
  userId: string,
  x: {
    ev: EventRow;
    alert: ParsedAlert;
    account: AccountRef;
    accounts: AccountRef[];
    source: { id: string; accountKey: "last4" | "forwarded_from" };
    parserMeta: { parserId: string; parserVersion: number };
    forwardedFor: string | null;
    receivedAt: string;
    /** The source's own live switch (a bank connection's mode); null = email sync's. */
    sourceLive: boolean | null;
    /**
     * Names to try for the merchant, best first (bank feed). The first that
     * already has a merchant rule wins, so a line files under the merchant an
     * email alert taught; with none, the first. Absent: `alert.merchantRaw`.
     */
    merchantRaws?: string[];
    /** Bank feed: the row this line's earlier version created or matched (decide.ts). */
    feedSiblingId?: string | null;
    /** Bank feed, shadow: the earlier version would have created a row (none exists to update). */
    siblingShadowCreate?: boolean;
  },
): Promise<ProcessResult> {
  const { ev, account, accounts, parserMeta } = x;
  const eventId = ev.id;

  // 7. Context.
  const [settings, timeZone, defaultAccountId, categories] = await Promise.all([
    getEmailSyncSettings(sql, userId),
    loadScopeTimezone(sql, userId),
    getDefaultAccountId(sql, userId),
    loadCategories(sql, userId),
  ]);
  // The household's own categories: which a rule may file into, and which
  // allow a tip or a pump hold.
  const categoryNames = activeCategoryNames(categories);
  const occurredAt = resolveAlertOccurredAt({
    occurredAt: x.alert.occurredAt,
    occurredDate: x.alert.occurredDate,
    emailReceivedAt: x.receivedAt,
    timeZone,
  });

  let alert = x.alert;
  let key = merchantKey(alert.merchantRaw);
  let merchant: MerchantRule | null = null;
  const raws = x.merchantRaws?.length ? x.merchantRaws : [alert.merchantRaw];
  for (const raw of raws) {
    const k = merchantKey(raw);
    const rule = await loadMerchantByKey(sql, userId, k);
    if (rule) {
      alert = { ...alert, merchantRaw: raw };
      key = k;
      merchant = rule;
      break;
    }
  }
  const candidates = await loadCandidates(sql, userId, occurredAt);
  // The earlier version's row may sit outside the date window (a slow posting).
  if (x.feedSiblingId && !candidates.some((c) => c.id === x.feedSiblingId)) {
    const sibling = await loadCandidateById(sql, userId, x.feedSiblingId);
    if (sibling) candidates.push(sibling);
  }

  // Shadow if the source is in shadow NOW, or was when this arrived —
  // switching to live never backfills what arrived during shadow.
  const sourceLive = x.sourceLive ?? settings.mode === "live";
  const mode = sourceLive && ev.mode_at_receipt === "live" ? "live" : "shadow";

  // 8. Decide (pure).
  let plan: Plan = decide({
    mode,
    timeZone,
    internalCounterparties: settings.internalCounterparties.map(normalizeCounterparty),
    parser: x.source,
    event: {
      id: ev.id,
      gmailMessageId: ev.gmail_message_id,
      bodySha256: ev.body_sha256,
      forwardedFor: x.forwardedFor,
      feedAccountId: ev.feed_account_id,
      receivedAt: x.receivedAt,
    },
    alert,
    occurredAt,
    merchantKey: key,
    merchant,
    account,
    accounts,
    defaultAccountId,
    candidates,
    feedSiblingId: x.feedSiblingId ?? null,
    categories: categoryNames,
    config: emailCategoryConfig(categories),
  });

  // Shadow: a posted line whose pending version "would have created" a row
  // would, live, update that row — so report that, not a second creation.
  if (mode === "shadow" && x.siblingShadowCreate && plan.action === "create") {
    plan = {
      action: "followup",
      status: "followup",
      reason: alert.isPending ? "feed_pending_updated" : "feed_pending_posted",
      transactionId: "",
      oldAmountCents: alert.amountCents,
      newAmountCents: alert.amountCents,
      changeReason: "posted",
      autoMerged: false,
      isPending: alert.isPending,
    };
  }

  const summary = {
    accountId: account.id,
    accountName: account.name,
    occurredAt,
    merchantKey: key,
    merchantName: merchant?.displayName ?? displayNameFromRaw(alert.merchantRaw),
    amountCents: alert.amountCents,
    alertKind: alert.kind,
    mode,
  };

  // 9. Apply — or, in shadow, store what WOULD have happened and nothing else.
  if (mode === "shadow") {
    await finishEvent(sql, userId, eventId, {
      status: "shadow",
      reason: plan.reason,
      ...parserMeta,
      parsed: alert,
      decision: { ...plan, wouldBe: plan.status, summary },
    });
    return { status: "shadow", reason: plan.reason, transactionId: null };
  }

  const { transactionId } = await applyPlan(sql, {
    userId,
    eventId,
    occurredAt,
    merchantKey: key,
    merchantRaw: alert.merchantRaw,
    merchant,
    plan,
    ...parserMeta,
    parsed: alert,
    decisionExtra: { summary },
    categories: categoryNames,
  });

  // 10. Notify (Phase 5). Never fails the request.
  if (plan.action === "create" && plan.notify && transactionId) {
    try {
      await notifyNeedsReview(sql, userId, {
        transactionId,
        accountId: account.id,
        accountName: account.name,
        merchantName: summary.merchantName,
        amountCents: alert.amountCents,
        choices: plan.choices,
        description: plan.transactions.find((t) => t.ref === "primary")?.description ?? null,
        toPerson: x.source.id === "venmo" || alert.venmo === true,
      });
    } catch (err) {
      console.error("email-sync: push fan-out failed", err instanceof Error ? err.message : err);
    }
  }

  return { status: plan.status, reason: plan.reason, transactionId };
}

/**
 * One posted bank-feed line (docs/plaid-setup.md). Stored by lib/plaid/sync.ts
 * with the Plaid transaction in `raw_text` — never selected by any route,
 * exactly like an email body — so a re-read re-maps it with the current
 * mapper version.
 *
 * Its account is the Stash account a person picked for that Plaid account.
 * Not picked yet (or since deleted): the line WAITS in `received`, and saving
 * the pick processes it. Never a guess, as with unmatched email alerts.
 */
async function processFeedEvent(
  sql: Sql,
  userId: string,
  ev: EventRow,
  finish: (status: string, reason: string | null, extra?: Parameters<typeof finishEvent>[3]) => Promise<ProcessResult>,
): Promise<ProcessResult> {
  const parserMeta = { parserId: "plaid", parserVersion: PLAID_MAPPER_VERSION };

  let tx: PlaidTransaction;
  try {
    tx = JSON.parse(ev.raw_text ?? "") as PlaidTransaction;
  } catch {
    return finish("unparsed", "plaid_bad_stored_line", { status: "unparsed", ...parserMeta });
  }

  const links = (await sql`
    SELECT pa.financial_account_id, pa.skip, pa.type, i.mode
      FROM plaid_accounts pa
      JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
     WHERE pa.user_id = ${userId} AND pa.account_id = ${ev.feed_account_id}
  `) as Array<{ financial_account_id: string | null; skip: boolean; type: string | null; mode: string }>;
  const link = links[0];
  if (link?.skip) return finish("ignored", "account_not_imported", { status: "ignored", ...parserMeta });

  const wait = async (reason: string): Promise<ProcessResult> => {
    await sql`
      UPDATE email_events SET status_reason = ${reason}
       WHERE user_id = ${userId} AND id = ${ev.id}::uuid AND status = 'received'
    `;
    return { status: "received", reason, transactionId: null };
  };
  if (!link?.financial_account_id) return wait("plaid_waiting_for_account");

  const accounts = await loadAlertAccounts(sql, userId);
  const account = accounts.find((a) => a.id === String(link.financial_account_id));
  if (!account) return wait("plaid_account_deleted");

  // A Venmo account's lines are read like Venmo's receipts (toAlert.ts venmoLine).
  const line = plaidToAlert(tx, link.type, { venmo: isVenmoAccount(account) });
  if ("ignore" in line) return finish("ignored", line.ignore, { status: "ignored", ...parserMeta });
  if ("unparsed" in line) return finish("unparsed", line.unparsed, { status: "unparsed", ...parserMeta });
  const alert = sanitizeAlert(line.alert);
  if (!alert) return finish("unparsed", "invalid_parse", { status: "unparsed", ...parserMeta, parsed: line.alert });

  // This line's EARLIER version, if Stash handled one: the pending line a
  // posted one replaces (Plaid's own link), or — for `plaid:<id>@<amount>-<p>`,
  // a modification lib/plaid/sync.ts stored — the same line before it changed.
  const siblingGmailId = ev.gmail_message_id.includes("@")
    ? ev.gmail_message_id.slice(0, ev.gmail_message_id.indexOf("@"))
    : tx.pending_transaction_id
      ? `plaid:${tx.pending_transaction_id}`
      : null;
  let feedSiblingId: string | null = null;
  let siblingShadowCreate = false;
  if (siblingGmailId) {
    const sib = (await sql`
      SELECT status, transaction_id, decision->>'action' AS action
        FROM email_events
       WHERE user_id = ${userId} AND gmail_message_id = ${siblingGmailId} AND feed = 'plaid'
    `) as Array<{ status: string; transaction_id: string | null; action: string | null }>;
    feedSiblingId = sib[0]?.transaction_id ?? null;
    siblingShadowCreate = sib[0]?.status === "shadow" && sib[0]?.action === "create";
  }

  return decideAndApply(sql, userId, {
    feedSiblingId,
    siblingShadowCreate,
    ev,
    alert,
    account,
    accounts,
    // No parser's accounts to prefer: a last four a line names (an online
    // transfer's other side) resolves only when exactly one account has it.
    source: { id: "plaid", accountKey: "last4" },
    parserMeta,
    forwardedFor: null,
    receivedAt: toIso(ev.received_at),
    sourceLive: link.mode === "live",
    merchantRaws: line.merchantRaws,
  });
}
