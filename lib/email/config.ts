/**
 * Every tunable threshold for email sync, in one place (plan §5.6).
 *
 * The heuristic switches are also the Phase 4 rollback: turning one off makes
 * that rule fall through to "a new, separate transaction", which is always
 * safe — at worst it leaves a pending row for the CSV pass to correct.
 */
export const EMAIL_SYNC_CONFIG = {
  /** How far back a follow-up alert may look for the purchase it updates. */
  followupWindowDays: 5,
  /** D3: a tip may raise the amount by up to this much… */
  tipMaxIncreasePct: 35,
  /** …and only when the new alert is at least this long after the first. */
  tipMinGapHours: 12,
  /**
   * A small bill's tip can be most of the bill ($3 on $6.20). Where a
   * person's number is one side of the match — a hand-logged total against
   * its alert, a statement line in Reconcile — the allowance is the
   * percentage or this much, whichever is more (`tipCeilingCents`). The
   * alert-to-alert tip merge keeps the bare percentage: there, two real
   * coffees at one café would merge into one.
   */
  tipMinAllowanceCents: 500,
  /** Pre-authorization amounts a pump places before the real fill-up. */
  gasHoldExactAmounts: [1.0],
  /** Round holds in this range (whole multiples of $25) also count. */
  gasHoldRoundRange: [50, 200] as [number, number],
  /**
   * Categories whose final amount may be a tip, and whose pre-authorization
   * is a pump hold. These are the defaults (the 16 Stash always had); the
   * pipeline, manual entries and Reconcile pass each household's own, from
   * its categories' settings (lib/categories.ts `emailCategoryConfig`).
   */
  tipCategories: ["Eating Out", "Dates"] as readonly string[],
  gasCategories: ["Gas"] as readonly string[],
  /** Two copies of one alert (redelivery, both spouses forwarding). */
  duplicateAlertWindowMinutes: 15,
  /** A manual entry and an alert for the same purchase. */
  manualMatchWindowDays: 2,
  /** Reconcile's "Correct to $X & link" suggestion. */
  csvSuggestWindowDays: 3,
  csvSuggestMaxIncreasePct: 35,
  /** Pairing a bank/card VENMO line with the Venmo receipt (D4). */
  venmoCardMatchWindowDays: 1,
  /**
   * Pairing two emails about one card payment or account-to-account transfer
   * (the paying bank's and the card's). Wider than Venmo's: a payment is
   * "sent" one day and "posted" by the card a business day or two later.
   */
  transferMatchWindowDays: 3,
  /**
   * A posted-activity summary line (Wells Fargo "Your account update") counts
   * as already recorded by anything on that account with the same amount and
   * direction this many days either side. Posting lags the alert by a day or
   * two, more over a weekend.
   */
  postedSummaryMatchDays: 5,
  /**
   * A bank-feed PENDING line and a card alert are the same authorization,
   * seen minutes to hours apart — so either one counts the other as already
   * recorded only within this many days. Narrower than a posted line's window:
   * two same-amount purchases a few days apart are two purchases.
   */
  pendingFeedMatchDays: 1,
  /** Settings turns amber after this long with no heartbeat. */
  heartbeatStaleMinutes: 30,
  /** Budget shows a banner after this long with no heartbeat. */
  heartbeatBannerHours: 6,
  /** Abuse guard on the ingest route, per scope. */
  maxEventsPerMinute: 120,
  /** Bodies larger than this are refused (the script caps at 1 MB). */
  maxBodyBytes: 2 * 1024 * 1024,

  // ---- Phase 4 switches (rollback = set to false) ------------------------
  enableGasHoldHeuristic: true as boolean,
  enableTipHeuristic: true as boolean,
  enableOutOfOrder: true as boolean,
  /** D4: create Venmo transfers. Off = record Venmo legs as ignored. */
  enableVenmoTransfers: true as boolean,
  /**
   * Card payments and transfers between your own accounts become transfer
   * rows. Off = recorded as ignored (`transfer_not_tracked`) and left to
   * Reconcile, as before.
   */
  enableAccountTransfers: true as boolean,
  /** Manual↔email matching tolerates tip / gas-hold amounts, not just equal. */
  enableToleranceLinking: true as boolean,
} as const;

/**
 * Starter category guesses for brand-new merchants, matched against the
 * merchantKey output (whole key, or key prefix followed by a space). A guess
 * counts provisionally — marked unconfirmed — until someone answers (D2), and
 * never creates a rule on its own. Edit freely; a guess is used only where the
 * household has a category of that name.
 */
export const STARTER_GUESSES: Record<string, string> = {
  CHEVRON: "Gas",
  SHELL: "Gas",
  HARMONS: "Groceries",
  MACEYS: "Groceries",
  SMITHS: "Groceries",
};
