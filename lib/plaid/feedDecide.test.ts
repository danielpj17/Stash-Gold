import { describe, expect, it } from "vitest";
import { decide, type AccountRef, type CandidateRow, type DecideContext } from "@/lib/email/decide";
import { merchantKey } from "@/lib/email/merchantKey";
import { plaidToAlert, type PlaidTransaction } from "@/lib/plaid/toAlert";

/**
 * A Plaid line end to end through the REAL decide(): mapped by plaidToAlert,
 * then decided as the pipeline does for `feed = 'plaid'` events. The point of
 * the bank feed is that it only adds what's missing — these pin that down.
 * (Invented names and numbers; the repo is public.)
 */

const CARD: AccountRef = {
  id: "acct-card",
  name: "Example Visa",
  kind: "credit_card",
  isDefault: false,
  alertSource: "examplebank",
  alertLast4: "4821",
  alertForwardedFrom: null,
  alertUnnumbered: false,
  paymentsFrom: null,
  unattendedAction: "keep_in_review",
};
const CHECKING: AccountRef = { ...CARD, id: "acct-checking", name: "Checking", kind: "checking", isDefault: true, alertLast4: "1111" };

const POSTED_DAY = "2026-11-11";
const ALERT_AT = "2026-11-10T19:00:00.000Z";

function plaid(over: Partial<PlaidTransaction>): PlaidTransaction {
  return {
    transaction_id: "tx_1",
    account_id: "acct_1",
    amount: 14.82,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    date: POSTED_DAY,
    authorized_date: "2026-11-10",
    name: "Example Burger",
    merchant_name: "Example Burger",
    original_description: "EXAMPLE BURGER F1234 SPRINGFIELD IL",
    pending: false,
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_FAST_FOOD" },
    ...over,
  };
}

function row(over: Partial<CandidateRow>): CandidateRow {
  return {
    id: "row-1",
    kind: "expense",
    occurredAt: ALERT_AT,
    createdAt: ALERT_AT,
    amountCents: 1482,
    originalAmountCents: null,
    category: null,
    reviewStatus: "needs_review",
    source: "email",
    account: CARD.id,
    transferFrom: null,
    transferTo: null,
    isPending: true,
    merchantId: null,
    emailEventId: "ev-alert",
    autoMerged: false,
    claimed: false,
    eventGmailMessageId: "gm-alert",
    eventBodySha256: "sha-alert",
    eventForwardedFor: null,
    eventKind: "purchase",
    eventMerchantKey: merchantKey("EXAMPLE BURGER F1234"),
    ...over,
  };
}

function decideFeed(
  t: PlaidTransaction,
  account: AccountRef,
  candidates: CandidateRow[],
  accounts = [CARD, CHECKING],
  feedSiblingId: string | null = null,
) {
  const line = plaidToAlert(t, account.kind === "credit_card" ? "credit" : "depository");
  if (!("alert" in line)) throw new Error(`not an alert: ${JSON.stringify(line)}`);
  const ctx: DecideContext = {
    mode: "live",
    timeZone: "America/Denver",
    internalCounterparties: [],
    parser: { id: "plaid", accountKey: "last4" },
    event: {
      id: "ev-feed",
      gmailMessageId: `plaid:${t.transaction_id}`,
      bodySha256: "sha-feed",
      forwardedFor: null,
      receivedAt: `${POSTED_DAY}T15:00:00.000Z`,
      feedAccountId: t.account_id,
    },
    alert: line.alert,
    occurredAt: `${line.alert.occurredDate}T12:00:00.000Z`,
    merchantKey: merchantKey(line.alert.merchantRaw),
    merchant: null,
    account,
    accounts,
    defaultAccountId: CHECKING.id,
    candidates,
    feedSiblingId,
  };
  return decide(ctx);
}

/** A row a Plaid PENDING line created: its event id is `plaid:…`. */
function feedRow(over: Partial<CandidateRow>): CandidateRow {
  return row({
    id: "feed-row",
    emailEventId: "ev-feed-pending",
    eventGmailMessageId: "plaid:tx_pending",
    eventBodySha256: "sha-feed-pending",
    eventMerchantKey: merchantKey("EXAMPLE BURGER F1234 SPRINGFIELD IL"),
    eventFeedAccountId: "acct_1", // the same bank account plaid() lines come from
    ...over,
  });
}

describe("two lines from the same bank account are two charges", () => {
  it("keeps two same-amount coffees on one day as two purchases", () => {
    const firstCoffee = feedRow({ amountCents: 500, category: "Eating Out" });
    const plan = decideFeed(plaid({ transaction_id: "tx_2", pending: true, amount: 5 }), CARD, [firstCoffee]);
    expect(plan.action).toBe("create");
  });

  it("…and as two once posted", () => {
    const firstPosted = feedRow({ amountCents: 500, isPending: false, category: "Eating Out" });
    expect(decideFeed(plaid({ transaction_id: "tx_2", amount: 5 }), CARD, [firstPosted]).action).toBe("create");
  });

  it("still dedupes the same card fed through a second login (another Plaid account)", () => {
    const viaFirstLogin = feedRow({ eventFeedAccountId: "acct_other_login" });
    expect(decideFeed(plaid({ pending: true }), CARD, [viaFirstLogin])).toMatchObject({
      action: "duplicate",
      transactionId: "feed-row",
    });
  });

  it("lets a posted line the bank never linked find its own pending row", () => {
    const pendingRow = feedRow({});
    expect(decideFeed(plaid({ pending_transaction_id: null }), CARD, [pendingRow])).toMatchObject({
      action: "followup",
      transactionId: "feed-row",
      isPending: false,
    });
  });
});

describe("pending lines from the bank feed", () => {
  it("records a pending charge no alert announced — asked about now, not days later", () => {
    const plan = decideFeed(plaid({ pending: true, original_description: "EXAMPLE PUMP 0042", amount: 41.07 }), CARD, []);
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({ kind: "expense", amountCents: 4107, isPending: true, reviewStatus: "needs_review" });
    expect(plan.notify).toBe(true);
  });

  it("is the card alert that came first — never a second row, and not marked posted", () => {
    const plan = decideFeed(plaid({ pending: true }), CARD, [row({})]);
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("updates the row when its pending charge posts at a new amount (a tip)", () => {
    const pendingRow = feedRow({ amountCents: 2000, category: "Eating Out" });
    const plan = decideFeed(plaid({ amount: 23, pending_transaction_id: "tx_pending" }), CARD, [pendingRow], undefined, "feed-row");
    expect(plan).toMatchObject({
      action: "followup",
      reason: "feed_pending_posted",
      transactionId: "feed-row",
      oldAmountCents: 2000,
      newAmountCents: 2300,
      changeReason: "tip",
      isPending: false,
    });
  });

  it("marks the row posted when the amount didn't change", () => {
    const plan = decideFeed(plaid({ pending_transaction_id: "tx_pending" }), CARD, [feedRow({})], undefined, "feed-row");
    expect(plan).toMatchObject({ action: "followup", transactionId: "feed-row", newAmountCents: 1482, isPending: false });
  });

  it("updates the alert's row when the pending line it matched posts", () => {
    // The pending line was a duplicate of row-1 (an alert), so row-1 is the sibling.
    const plan = decideFeed(plaid({ amount: 16.5, pending_transaction_id: "tx_pending" }), CARD, [row({ category: "Eating Out" })], undefined, "row-1");
    expect(plan).toMatchObject({ action: "followup", transactionId: "row-1", newAmountCents: 1650, isPending: false });
  });

  it("never changes the amount of a reconciled row", () => {
    const plan = decideFeed(plaid({ amount: 23, pending_transaction_id: "tx_pending" }), CARD, [feedRow({ claimed: true })], undefined, "feed-row");
    expect(plan).toMatchObject({ action: "followup_ignored", transactionId: "feed-row" });
  });

  it("doesn't merge a second coffee into the first as a 'tip'", () => {
    const firstCoffee = feedRow({ amountCents: 500, category: "Eating Out", occurredAt: "2026-11-09T19:00:00.000Z" });
    const plan = decideFeed(plaid({ pending: true, amount: 5.5, authorized_date: "2026-11-10" }), CARD, [firstCoffee]);
    expect(plan).toMatchObject({ action: "create" });
  });

  it("updates a pre-tip card alert to the posted total when Plaid never saw it pending", () => {
    const alertRow = row({ amountCents: 2000, category: "Eating Out" });
    const plan = decideFeed(plaid({ amount: 23 }), CARD, [alertRow]);
    expect(plan).toMatchObject({
      action: "followup",
      reason: "posted_new_amount",
      transactionId: "row-1",
      newAmountCents: 2300,
      changeReason: "tip",
      isPending: false,
    });
  });

  it("never lowers a final amount a person entered", () => {
    // The person typed $23 (alert was $20); the bank posts $20 — leave it.
    const entered = row({ amountCents: 2300, originalAmountCents: 2000, category: "Eating Out" });
    expect(decideFeed(plaid({ amount: 20 }), CARD, [entered])).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });
});

describe("a card alert after the bank feed already recorded the charge", () => {
  function alertAfterFeed(candidates: CandidateRow[]) {
    const ctx: DecideContext = {
      mode: "live",
      timeZone: "America/Denver",
      internalCounterparties: [],
      parser: { id: "examplebank", accountKey: "last4" },
      event: { id: "ev-alert-late", gmailMessageId: "gm-late", bodySha256: "sha-late", forwardedFor: null, receivedAt: ALERT_AT },
      alert: {
        kind: "purchase",
        amountCents: 1482,
        merchantRaw: "EXAMPLE BURGER #1234", // worded differently from the bank's line
        accountHint: { last4: "4821" },
        occurredAt: null,
        occurredDate: null,
        isPending: true,
      },
      occurredAt: ALERT_AT,
      merchantKey: merchantKey("EXAMPLE BURGER #1234"),
      merchant: null,
      account: CARD,
      accounts: [CARD, CHECKING],
      defaultAccountId: CHECKING.id,
      candidates,
    };
    return decide(ctx);
  }

  it("is recognized as the same charge, whatever the merchant wording", () => {
    expect(alertAfterFeed([feedRow({ eventMerchantKey: "SOMETHING ELSE" })])).toMatchObject({
      action: "duplicate",
      reason: "recorded_by_bank_feed",
      transactionId: "feed-row",
    });
  });

  it("is still a new purchase when the feed's row is days away", () => {
    const old = feedRow({ occurredAt: "2026-11-05T19:00:00.000Z", eventMerchantKey: "SOMETHING ELSE" });
    expect(alertAfterFeed([old]).action).toBe("create");
  });
});

describe("a Plaid line through decide()", () => {
  it("marks the card alert that recorded it as posted — never a second row", () => {
    const plan = decideFeed(plaid({}), CARD, [row({})]);
    expect(plan).toMatchObject({
      action: "followup",
      reason: "posted_same_amount",
      transactionId: "row-1",
      newAmountCents: 1482,
      isPending: false,
    });
  });

  it("is a plain duplicate once that alert is already posted, or reconciled", () => {
    expect(decideFeed(plaid({}), CARD, [row({ isPending: false })])).toMatchObject({ action: "duplicate", transactionId: "row-1" });
    expect(decideFeed(plaid({}), CARD, [row({ claimed: true })])).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("is a duplicate of a charge someone chose not to categorize (now a transfer to Other)", () => {
    const wash = row({ kind: "transfer", account: null, transferFrom: CARD.id, transferTo: "Other", isPending: false, reviewStatus: "confirmed" });
    expect(decideFeed(plaid({}), CARD, [wash])).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("is a duplicate of a tipped meal whose final amount a person entered", () => {
    // Alert said $20.00; the person entered $23.00 from To categorize.
    const tipped = row({ amountCents: 2300, originalAmountCents: 2000, isPending: false, reviewStatus: "confirmed", category: "Eating Out" });
    const plan = decideFeed(plaid({ amount: 23 }), CARD, [tipped]);
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("links to a hand-logged purchase instead of adding a second", () => {
    const manual = row({ source: "manual", emailEventId: null, eventGmailMessageId: null, eventKind: null, account: CARD.id, isPending: false, category: "Eating Out", reviewStatus: "confirmed" });
    const plan = decideFeed(plaid({}), CARD, [manual]);
    expect(plan).toMatchObject({ action: "link", transactionId: "row-1" });
  });

  it("adds what nothing recorded — and asks, since nobody picked a category", () => {
    const plan = decideFeed(plaid({ original_description: "EXAMPLE PUMP 0042 SPRINGFIELD IL", merchant_name: "Example Pump", amount: 41.07 }), CARD, []);
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({ kind: "expense", amountCents: 4107, account: CARD.id, reviewStatus: "needs_review", isPending: false });
  });

  it("adds a card refund no alert announced as Income", () => {
    const plan = decideFeed(plaid({ amount: -19.99, original_description: "EXAMPLE STORE RETURN" }), CARD, []);
    expect(plan).toMatchObject({ action: "create", reason: "refund_as_income" });
  });

  it("completes a card payment from the card's side using its Payments come from", () => {
    const card = { ...CARD, paymentsFrom: CHECKING.id };
    const plan = decideFeed(
      plaid({ amount: -250, original_description: "AUTOPAY PAYMENT - THANK YOU", personal_finance_category: { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" } }),
      card,
      [],
      [card, CHECKING],
    );
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({ kind: "transfer", transferFrom: CHECKING.id, transferTo: card.id, reviewStatus: "confirmed" });
  });

  it("is the transfer a card's payment email already recorded, seen from checking", () => {
    const recorded = row({ id: "tr-1", kind: "transfer", account: null, transferFrom: CHECKING.id, transferTo: CARD.id, amountCents: 25000, isPending: false, reviewStatus: "confirmed", eventKind: "transfer" });
    const plan = decideFeed(plaid({ amount: 250, original_description: "EXAMPLE CARD ONLINE PMT 123456789", personal_finance_category: { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" } }), CHECKING, [recorded]);
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "tr-1" });
  });
});

describe("a transfer between two fed accounts, seen from both ends", () => {
  // Plaid cuts Wells Fargo's text short: neither line carries a last four.
  const SAVINGS: AccountRef = { ...CHECKING, id: "acct-savings", name: "Savings", kind: "savings", isDefault: false, alertLast4: null };
  const ACCTS = [CARD, CHECKING, SAVINGS];
  const out = plaid({
    transaction_id: "tx_out",
    account_id: "plaid_chk",
    amount: 200,
    authorized_date: null,
    name: "ONLINE TRANSFER TO DOE J WAY2SAVE SAVINGS X",
    merchant_name: null,
    original_description: "ONLINE TRANSFER TO DOE J WAY2SAVE SAVINGS X",
    personal_finance_category: { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_SAVINGS" },
  });
  const into = plaid({
    transaction_id: "tx_in",
    account_id: "plaid_sav",
    amount: -200,
    authorized_date: null,
    name: "ONLINE TRANSFER FROM DOE J EVERYDAY CHECKIN",
    merchant_name: null,
    original_description: "ONLINE TRANSFER FROM DOE J EVERYDAY CHECKIN",
    personal_finance_category: { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" },
  });
  const halfRow = (over: Partial<CandidateRow>) =>
    row({ id: "half", kind: "transfer", account: null, amountCents: 20000, isPending: false, eventKind: "transfer", occurredAt: `${POSTED_DAY}T12:00:00.000Z`, ...over });

  it("checking's line first: Checking → ?, waiting", () => {
    const plan = decideFeed(out, CHECKING, [], ACCTS);
    expect(plan).toMatchObject({ action: "create", reason: "transfer_side_unknown" });
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({ kind: "transfer", transferFrom: CHECKING.id, transferTo: null });
  });

  it("savings' line completes it instead of adding ? → Savings", () => {
    const waiting = halfRow({ transferFrom: CHECKING.id, eventGmailMessageId: "plaid:tx_out", eventFeedAccountId: "plaid_chk" });
    expect(decideFeed(into, SAVINGS, [waiting], ACCTS)).toMatchObject({
      action: "link",
      reason: "completed_transfer_side",
      transactionId: "half",
      update: { id: "half", transferTo: SAVINGS.id, reviewStatus: "confirmed" },
    });
  });

  it("in the other order too", () => {
    const waiting = halfRow({ transferTo: SAVINGS.id, eventGmailMessageId: "plaid:tx_in", eventFeedAccountId: "plaid_sav" });
    expect(decideFeed(out, CHECKING, [waiting], ACCTS)).toMatchObject({
      action: "link",
      transactionId: "half",
      update: { id: "half", transferFrom: CHECKING.id, reviewStatus: "confirmed" },
    });
  });

  it("once complete, a repeat of either line is already recorded", () => {
    const done = halfRow({ transferFrom: CHECKING.id, transferTo: SAVINGS.id, reviewStatus: "confirmed", eventGmailMessageId: "plaid:tx_out", eventFeedAccountId: "plaid_chk" });
    expect(decideFeed(into, SAVINGS, [done], ACCTS)).toMatchObject({ action: "duplicate", transactionId: "half" });
  });
});
