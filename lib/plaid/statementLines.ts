/**
 * PURE. The bank feed as a STATEMENT: each posted Plaid line on an account,
 * once, as Reconcile's matcher sees a CSV row (app/reconcile/CLAUDE.md
 * "Bank feed as a statement").
 *
 * Lines are stored as `email_events` rows (lib/plaid/sync.ts). One Plaid
 * transaction can have several events — the line itself (`plaid:<id>`) and
 * Plaid's modifications of it (`plaid:<id>@<cents>-<pending>`) — so the
 * LATEST version is the statement line. Pending lines are not statement lines
 * (a statement lists what posted); the posted line that replaces one has an
 * id of its own.
 *
 * The hash is `plaid:<transaction_id>`. It never comes from
 * generateTransactionHash and can never equal a CSV row's hash, so a claim on
 * a feed line can't be mistaken for one on an uploaded row (or vice versa).
 *
 * `linkedTransactionId` is the row the email pipeline recorded this line as —
 * created, linked to a hand entry, followed up or found as a duplicate. That
 * link is Plaid's line meeting Stash's own dedupe, not a guess, so Reconcile
 * shows it as matched without anyone approving it.
 */

/** One stored feed event, with only the fields read here (never the body). */
export type FeedEventRow = {
  gmail_message_id: string;
  status: string;
  transaction_id: string | null;
  /** From the stored Plaid line; all NULL once the 90-day purge has run. */
  raw_amount: string | number | null;
  raw_date: string | null;
  raw_authorized_date: string | null;
  raw_pending: string | boolean | null;
  raw_currency: string | null;
  raw_unofficial_currency: string | null;
  raw_name: string | null;
  raw_merchant_name: string | null;
  raw_original_description: string | null;
  /** What the mapper read; kept after the purge. */
  parsed: {
    kind?: string;
    amountCents?: number;
    merchantRaw?: string;
    occurredDate?: string | null;
    isPending?: boolean;
    transferDirection?: "in" | "out";
  } | null;
};

export type FeedStatementLine = {
  plaidTransactionId: string;
  hash: string;
  /** YYYY-MM-DD — when the money moved (the authorization date if Plaid has it). */
  date: string;
  /** Plaid's sign: positive = money OUT of the account. */
  plaidAmount: number;
  /** Plaid's cleaned name first; the bank's own text when there is none. */
  description: string;
  /** The bank's statement text (`original_description`), when Plaid sent it. */
  bankText: string | null;
  /** The transaction the pipeline recorded this line as, if any. */
  linkedTransactionId: string | null;
};

/** Pipeline outcomes whose `transaction_id` is the row this line IS. */
const LINKED_STATUSES = new Set(["created", "linked", "followup", "duplicate", "followup_ignored_reconciled"]);

export function feedLineHash(plaidTransactionId: string): string {
  return `plaid:${plaidTransactionId}`;
}

/** `plaid:<id>` or `plaid:<id>@<cents>-<p>` → `<id>`. */
export function basePlaidId(gmailMessageId: string): string | null {
  if (!gmailMessageId.startsWith("plaid:")) return null;
  const rest = gmailMessageId.slice("plaid:".length);
  const at = rest.indexOf("@");
  const id = at === -1 ? rest : rest.slice(0, at);
  return id || null;
}

function isoDate(v: unknown): string | null {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

function clean(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

function truthy(v: unknown): boolean | null {
  if (v === null || v === undefined) return null;
  return v === true || v === "true";
}

/** Money out from what the mapper stored, for a line whose raw copy is purged. */
function parsedPlaidAmount(p: NonNullable<FeedEventRow["parsed"]>): number | null {
  const cents = Number(p.amountCents);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  let out: boolean;
  if (p.kind === "transfer") out = p.transferDirection === "out";
  else if (p.kind === "payment_received" || p.kind === "refund") out = false;
  else if (p.kind === "purchase" || p.kind === "posted" || p.kind === "payment_sent") out = true;
  else return null;
  return (out ? cents : -cents) / 100;
}

/**
 * One version → a statement line, or null when it isn't one (pending, not
 * USD, no amount or date).
 */
function lineOf(row: FeedEventRow, id: string): Omit<FeedStatementLine, "linkedTransactionId"> | null {
  const hasRaw = row.raw_amount !== null && row.raw_amount !== undefined;
  const p = row.parsed ?? null;

  const pending = truthy(row.raw_pending) ?? (p?.isPending === true);
  if (pending) return null;
  if (hasRaw) {
    if (row.raw_unofficial_currency) return null;
    if (row.raw_currency && row.raw_currency !== "USD") return null;
  }

  const plaidAmount = hasRaw ? Number(row.raw_amount) : p ? parsedPlaidAmount(p) : null;
  if (plaidAmount === null || !Number.isFinite(plaidAmount) || Math.round(plaidAmount * 100) === 0) return null;

  const date = hasRaw
    ? isoDate(row.raw_authorized_date) ?? isoDate(row.raw_date)
    : isoDate(p?.occurredDate);
  if (!date) return null;

  const bankText = clean(row.raw_original_description) || null;
  const merchant = clean(row.raw_merchant_name);
  // A Venmo account's lines all carry merchant "Venmo"; the name says who.
  const description =
    (merchant && !/^venmo$/i.test(merchant) ? merchant : "") ||
    clean(row.raw_name) ||
    bankText ||
    clean(p?.merchantRaw) ||
    "Bank line";

  return {
    plaidTransactionId: id,
    hash: feedLineHash(id),
    date,
    plaidAmount: Math.round(plaidAmount * 100) / 100,
    description: description.slice(0, 300),
    bankText,
  };
}

/**
 * Stored events (in the order they were stored) → one statement line per
 * posted Plaid transaction, newest version wins.
 */
export function feedStatementLines(rows: FeedEventRow[]): FeedStatementLine[] {
  const versions = new Map<string, FeedEventRow[]>();
  for (const row of rows) {
    const id = basePlaidId(String(row.gmail_message_id ?? ""));
    if (!id) continue;
    const list = versions.get(id) ?? [];
    list.push(row);
    versions.set(id, list);
  }

  const lines: FeedStatementLine[] = [];
  for (const [id, list] of versions) {
    const latest = list[list.length - 1];
    const line = lineOf(latest, id);
    if (!line) continue;
    // The row this line was recorded as: its latest version's, else an
    // earlier version's (a modification the pipeline left alone).
    let linked: string | null = null;
    for (let i = list.length - 1; i >= 0 && !linked; i -= 1) {
      const v = list[i];
      if (v.transaction_id && LINKED_STATUSES.has(v.status)) linked = String(v.transaction_id);
    }
    lines.push({ ...line, linkedTransactionId: linked });
  }
  return lines;
}

/**
 * Plaid's sign (+ = out) → the account's statement convention, so feed lines
 * and the account's uploaded CSV rows read the same way in one matcher run:
 * money out is NEGATIVE unless the account's CSV says outflows are positive.
 * Matching compares absolute amounts; this only decides how an unmatched line
 * is classified (income vs. needs an expense).
 */
export function toStatementAmount(plaidAmount: number, outflowIsPositive: boolean): number {
  return outflowIsPositive ? plaidAmount : -plaidAmount;
}
