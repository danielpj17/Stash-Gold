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

function decideFeed(t: PlaidTransaction, account: AccountRef, candidates: CandidateRow[], accounts = [CARD, CHECKING]) {
  const line = plaidToAlert(t, account.kind === "credit_card" ? "credit" : "depository");
  if (!("alert" in line)) throw new Error(`not an alert: ${JSON.stringify(line)}`);
  const ctx: DecideContext = {
    mode: "live",
    timeZone: "America/Denver",
    internalCounterparties: [],
    parser: { id: "plaid", accountKey: "last4" },
    event: { id: "ev-feed", gmailMessageId: `plaid:${t.transaction_id}`, bodySha256: "sha-feed", forwardedFor: null, receivedAt: `${POSTED_DAY}T15:00:00.000Z` },
    alert: line.alert,
    occurredAt: `${line.alert.occurredDate}T12:00:00.000Z`,
    merchantKey: merchantKey(line.alert.merchantRaw),
    merchant: null,
    account,
    accounts,
    defaultAccountId: CHECKING.id,
    candidates,
  };
  return decide(ctx);
}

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
