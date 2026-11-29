/**
 * Sync status (/sync-status): what email alerts and the bank feed each
 * caught, per account. PURE — the route runs the queries, these tally them —
 * so the rules for "who saw what" are unit-tested (lib/syncStatus.test.ts).
 */

/** What an event amounted to. A shadow event counts as what it WOULD have done. */
export type Outcome = "added" | "matched" | "skipped" | "asked" | "problem" | "waiting";

export function outcomeOf(status: string, wouldBe: string | null): Outcome {
  const s = status === "shadow" ? (wouldBe ?? "") : status;
  switch (s) {
    case "created":
      return "added";
    case "linked":
    case "followup":
    case "duplicate":
    case "followup_ignored_reconciled":
      return "matched";
    case "ignored":
      return "skipped";
    case "ambiguous":
      return "asked";
    case "received":
      return "waiting";
    default:
      return "problem"; // unparsed, unauthenticated, unknown_account
  }
}

export type SourceStats = {
  total: number;
  added: number;
  matched: number;
  skipped: number;
  asked: number;
  problem: number;
  waiting: number;
  /** Of `total`, how many were decided in shadow (nothing written). */
  shadow: number;
  lastAt: string | null;
};

export function emptyStats(): SourceStats {
  return { total: 0, added: 0, matched: 0, skipped: 0, asked: 0, problem: 0, waiting: 0, shadow: 0, lastAt: null };
}

/** One GROUP BY row: events for an account (null = none could be named), by source and outcome. */
export type EventCountRow = {
  account_id: string | null;
  is_feed: boolean;
  status: string;
  would_be: string | null;
  n: number | string;
  last_at: string | Date | null;
};

function iso(v: string | Date | null): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export type EventTally = {
  byAccount: Record<string, { email: SourceStats; plaid: SourceStats }>;
  /** Events no account could be named for (a reader failure, an unknown card). */
  unassigned: { email: SourceStats; plaid: SourceStats };
};

export function tallyEvents(rows: EventCountRow[]): EventTally {
  const byAccount: EventTally["byAccount"] = {};
  const unassigned = { email: emptyStats(), plaid: emptyStats() };
  for (const r of rows) {
    const n = Number(r.n) || 0;
    if (n === 0) continue;
    const bucket = r.account_id
      ? (byAccount[r.account_id] ??= { email: emptyStats(), plaid: emptyStats() })
      : unassigned;
    const stats = r.is_feed ? bucket.plaid : bucket.email;
    stats.total += n;
    stats[outcomeOf(r.status, r.would_be)] += n;
    if (r.status === "shadow") stats.shadow += n;
    const last = iso(r.last_at);
    if (last && (!stats.lastAt || last > stats.lastAt)) stats.lastAt = last;
  }
  return { byAccount, unassigned };
}

/** A transaction in the window, and which sources reported it. */
export type CoverageRow = {
  account: string | null;
  transfer_from: string | null;
  transfer_to: string | null;
  occurred_at: string | Date;
  source: string;
  by_email: boolean;
  by_plaid: boolean;
};

export type Coverage = {
  /** Both an alert email and the bank feed reported it: the two agree. */
  both: number;
  emailOnly: number;
  /** Only the bank feed: something alert emails missed. */
  plaidOnly: number;
  /** Logged by hand, and the bank feed confirmed it. */
  handConfirmed: number;
  /**
   * Email-only on an account the bank feed covers, old enough that its posted
   * line should have arrived: a charge that never posted (a declined or
   * cancelled hold), one recorded twice, or a line the feed missed.
   */
  emailUnconfirmed: number;
};

export function emptyCoverage(): Coverage {
  return { both: 0, emailOnly: 0, plaidOnly: 0, handConfirmed: 0, emailUnconfirmed: 0 };
}

/** Posting takes 1–5 business days: an alert younger than this may simply not have posted. */
export const POSTING_GRACE_DAYS = 5;

/**
 * Per account, who reported each transaction. A transfer counts on both of
 * its accounts. `feedSince` is, per account the bank feed covers, the first
 * day its lines are recorded (the connection's start date) — an alert before
 * that was never going to be seen by the feed.
 */
export function tallyCoverage(
  rows: CoverageRow[],
  accountIds: Set<string>,
  feedSince: Record<string, string>,
  now = Date.now(),
): Record<string, Coverage> {
  const out: Record<string, Coverage> = {};
  const graceCutoff = now - POSTING_GRACE_DAYS * 86_400_000;
  for (const r of rows) {
    const when = (r.occurred_at instanceof Date ? r.occurred_at : new Date(r.occurred_at)).getTime();
    const day = new Date(when).toISOString().slice(0, 10);
    const ids = new Set([r.account, r.transfer_from, r.transfer_to].filter((x): x is string => !!x && accountIds.has(x)));
    for (const id of ids) {
      const c = (out[id] ??= emptyCoverage());
      const byHand = r.source === "manual" || r.source === "shortcut";
      if (r.by_email && r.by_plaid) c.both += 1;
      else if (r.by_email) {
        c.emailOnly += 1;
        const since = feedSince[id];
        if (since && day >= since && when < graceCutoff) c.emailUnconfirmed += 1;
      } else if (r.by_plaid && byHand) c.handConfirmed += 1;
      else if (r.by_plaid) c.plaidOnly += 1;
    }
  }
  return out;
}
