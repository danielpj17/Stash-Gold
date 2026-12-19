import { describe, expect, it } from "vitest";
import { decide, type AccountRef, type CandidateRow, type DecideContext } from "@/lib/email/decide";
import { merchantKey } from "@/lib/email/merchantKey";
import type { MerchantRule } from "@/lib/email/rules";
import type { ParsedAlert } from "@/lib/email/types";
import { plaidToAlert, type PlaidTransaction } from "@/lib/plaid/toAlert";

/**
 * Venmo through the bank feed: a line from a Venmo account is held to the
 * same rules as Venmo's own receipt (decide.ts `fromVenmo`). Invented names
 * and numbers; the repo is public.
 */

const BASE: AccountRef = {
  id: "acct-checking",
  name: "Checking",
  kind: "checking",
  isDefault: true,
  alertSource: "examplebank",
  alertLast4: "1111",
  alertForwardedFrom: null,
  alertUnnumbered: false,
  paymentsFrom: null,
  unattendedAction: "keep_in_review",
};
const CHECKING = BASE;
const CARD: AccountRef = { ...BASE, id: "acct-card", name: "Example Visa", kind: "credit_card", isDefault: false, alertLast4: "4821" };
/** Has Venmo email forwarding. */
const VENMO_A: AccountRef = { ...BASE, id: "acct-venmo-a", name: "Venmo - A", kind: "other", isDefault: false, alertSource: "venmo", alertLast4: null, alertForwardedFrom: "a@example.com" };
/** No Venmo email — fed only by a Venmo bank connection. */
const VENMO_B: AccountRef = { ...BASE, id: "acct-venmo-b", name: "Venmo - B", kind: "other", isDefault: false, alertSource: null, alertLast4: null, isVenmo: true };
const ALL = [CHECKING, CARD, VENMO_A, VENMO_B];

const DAY = "2026-11-12";

function tx(over: Partial<PlaidTransaction>): PlaidTransaction {
  return {
    transaction_id: "vtx_1",
    account_id: "plaid_venmo_b",
    amount: 20,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    date: DAY,
    authorized_date: null,
    name: "Payment to Jane Doe",
    merchant_name: null,
    original_description: null,
    pending: false,
    personal_finance_category: { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" },
    ...over,
  };
}

function venmoAlert(t: PlaidTransaction): ParsedAlert {
  const line = plaidToAlert(t, "depository", { venmo: true });
  if (!("alert" in line)) throw new Error(`not an alert: ${JSON.stringify(line)}`);
  return line.alert;
}

function row(over: Partial<CandidateRow>): CandidateRow {
  return {
    id: "row-1",
    kind: "expense",
    occurredAt: `${DAY}T12:00:00.000Z`,
    createdAt: `${DAY}T12:00:00.000Z`,
    amountCents: 2000,
    originalAmountCents: null,
    category: null,
    reviewStatus: "needs_review",
    source: "email",
    account: VENMO_B.id,
    transferFrom: null,
    transferTo: null,
    isPending: false,
    merchantId: null,
    emailEventId: "ev-other",
    autoMerged: false,
    claimed: false,
    eventGmailMessageId: "gm-other",
    eventBodySha256: "sha-other",
    eventForwardedFor: null,
    eventKind: "payment_sent",
    eventMerchantKey: merchantKey("Jane Doe"),
    ...over,
  };
}

function ctxFor(
  alert: ParsedAlert,
  account: AccountRef,
  candidates: CandidateRow[],
  opts: { merchant?: MerchantRule | null; internal?: string[]; parser?: string; accounts?: AccountRef[]; feedAccountId?: string } = {},
): DecideContext {
  const parser = opts.parser ?? "plaid";
  return {
    mode: "live",
    timeZone: "America/Denver",
    internalCounterparties: opts.internal ?? [],
    parser: { id: parser, accountKey: parser === "venmo" ? "forwarded_from" : "last4" },
    event: {
      id: "ev-this",
      gmailMessageId: parser === "plaid" ? "plaid:vtx_1" : "gm-this",
      bodySha256: "sha-this",
      forwardedFor: parser === "venmo" ? "a@example.com" : null,
      receivedAt: `${DAY}T15:00:00.000Z`,
      feedAccountId: parser === "plaid" ? (opts.feedAccountId ?? "plaid_venmo_b") : null,
    },
    alert,
    occurredAt: `${alert.occurredDate ?? DAY}T12:00:00.000Z`,
    merchantKey: merchantKey(alert.merchantRaw),
    merchant: opts.merchant ?? null,
    account,
    accounts: opts.accounts ?? ALL,
    defaultAccountId: CHECKING.id,
    candidates,
  };
}

function rule(over: Partial<MerchantRule>): MerchantRule {
  return { id: "m-jane", displayName: "Jane Doe", mode: "ask_all", category: null, shortlist: [], defaultCategory: null, ...over };
}

describe("reading a Venmo account's line", () => {
  it("is a payment to the person it names, like Venmo's receipt", () => {
    expect(venmoAlert(tx({}))).toMatchObject({
      kind: "payment_sent",
      merchantRaw: "Jane Doe",
      counterparty: "Jane Doe",
      venmo: true,
      postedSummary: true,
    });
  });

  it("takes the person from whichever field names someone other than Venmo", () => {
    expect(venmoAlert(tx({ merchant_name: "Venmo", name: "VENMO * FROM JANE DOE", amount: -15 }))).toMatchObject({
      kind: "payment_received",
      counterparty: "JANE DOE",
    });
    const anonymous = venmoAlert(tx({ merchant_name: "Venmo", name: "VENMO", original_description: "VENMO PAYMENT 1029384756" }));
    expect(anonymous).toMatchObject({ kind: "payment_sent", merchantRaw: "Venmo payment" });
    expect(anonymous.counterparty).toBeUndefined();
  });

  it("keeps the note out of the person: Plaid's real shape is Name \"note\"", () => {
    const real = 'Jane Doe "Pay period ending 11/27"';
    const alert = venmoAlert(tx({ amount: -250, name: real, original_description: real }));
    expect(alert).toMatchObject({
      kind: "payment_received",
      merchantRaw: "Jane Doe",
      counterparty: "Jane Doe",
      memo: "Pay period ending 11/27",
    });
    // Every note from one person is that one person's merchant key.
    const other = venmoAlert(tx({ amount: -40, name: 'Jane Doe "Thank you!"' }));
    expect(merchantKey(other.merchantRaw)).toBe(merchantKey(alert.merchantRaw));
  });

  it("reads a note Plaid cut short, with no closing quote", () => {
    expect(venmoAlert(tx({ name: 'Jane Doe "Thank you for your help!!! You can' }))).toMatchObject({
      counterparty: "Jane Doe",
      memo: "Thank you for your help!!! You can",
    });
  });

  it("is a transfer when Venmo moves money to or from a bank", () => {
    expect(venmoAlert(tx({ name: "Standard transfer", amount: 100 }))).toMatchObject({ kind: "transfer", transferDirection: "out", merchantRaw: "Venmo transfer" });
    expect(venmoAlert(tx({ name: "Add money from bank", amount: -50 }))).toMatchObject({ kind: "transfer", transferDirection: "in" });
  });

  it("reads other accounts exactly as before", () => {
    const line = plaidToAlert(tx({ account_id: "plaid_chk", name: "VENMO PAYMENT", merchant_name: "Venmo" }), "depository");
    expect("alert" in line && line.alert.venmo).toBeFalsy();
  });
});

describe("a payment to a person, from the bank feed", () => {
  it("is never guessed — even after the same person was filed once", () => {
    const plan = decide(ctxFor(venmoAlert(tx({})), VENMO_B, [], { merchant: rule({ defaultCategory: "Groceries" }) }));
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({
      kind: "expense",
      account: VENMO_B.id,
      category: null,
      reviewStatus: "needs_review",
      description: "Venmo to Jane Doe",
    });
    expect(plan.notify).toBe(true);
  });

  it("still follows an explicit \"Always file Jane Doe this way\"", () => {
    const plan = decide(ctxFor(venmoAlert(tx({})), VENMO_B, [], { merchant: rule({ mode: "auto", category: "Gifts" }) }));
    expect(plan.action === "create" && plan.transactions[0]).toMatchObject({ category: "Gifts", reviewStatus: "confirmed" });
  });

  it("is ignored between the names that mean \"us\" (D6)", () => {
    const plan = decide(ctxFor(venmoAlert(tx({ name: "Payment to Pat Public" })), VENMO_B, [], { internal: ["pat public"] }));
    expect(plan).toMatchObject({ action: "ignore", reason: "internal_counterparty" });
  });

  it("is never read as a bank paying Venmo — no Venmo → Venmo transfer", () => {
    const plan = decide(ctxFor(venmoAlert(tx({ name: "VENMO", merchant_name: "Venmo" })), VENMO_B, []));
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.transactions).toHaveLength(1);
    expect(plan.transactions[0]).toMatchObject({ kind: "expense", account: VENMO_B.id, transferTo: null });
  });

  it("is the payment Venmo's email already recorded", () => {
    const emailed = row({ account: VENMO_A.id, eventForwardedFor: "a@example.com" });
    const plan = decide(ctxFor(venmoAlert(tx({})), VENMO_A, [emailed]));
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("fills in \"Which Venmo?\" on the card charge that funded it", () => {
    const cardLeg = row({
      id: "card-leg",
      kind: "transfer",
      account: null,
      transferFrom: CARD.id,
      transferTo: null,
      eventKind: "purchase",
      eventMerchantKey: merchantKey("VENMO *JANE DOE"),
    });
    const plan = decide(ctxFor(venmoAlert(tx({})), VENMO_B, [cardLeg]));
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    expect(plan.updates).toEqual([{ id: "card-leg", transferTo: VENMO_B.id, reviewStatus: "confirmed" }]);
  });
});

describe("money a person sends you, from the bank feed", () => {
  it("is a transfer from Other into that Venmo — a payback, not Income", () => {
    const plan = decide(ctxFor(venmoAlert(tx({ amount: -20, name: "Payment from Jane Doe" })), VENMO_B, []));
    expect(plan).toMatchObject({ action: "create", reason: "venmo_received" });
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({
      kind: "transfer",
      transferFrom: "Other",
      transferTo: VENMO_B.id,
      reviewStatus: "confirmed",
      description: "Venmo from Jane Doe",
    });
    expect(plan.notify).toBe(false);
  });

  it("is Income when that person is switched to Income (Rules → Money in)", () => {
    const plan = decide(
      ctxFor(venmoAlert(tx({ amount: -20, name: "Payment from Jane Doe" })), VENMO_B, [], {
        merchant: rule({ displayName: "Paycheck", moneyInAsIncome: true }),
      }),
    );
    expect(plan).toMatchObject({ action: "create", reason: "money_in_as_income", notify: false });
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({
      kind: "income",
      category: "Income",
      account: VENMO_B.id,
      reviewStatus: "confirmed",
      description: "Paycheck",
    });
  });

  it("a payment with a note still reaches the person switched to Income", () => {
    const real = 'Jane Doe "Payroll and Christmas!"';
    const alert = venmoAlert(tx({ amount: -300, name: real, original_description: real }));
    // The pipeline looks the merchant up by this key; it must be the person's.
    expect(merchantKey(alert.merchantRaw)).toBe(merchantKey("Jane Doe"));
    const plan = decide(ctxFor(alert, VENMO_B, [], { merchant: rule({ displayName: "Paycheck", moneyInAsIncome: true }) }));
    expect(plan).toMatchObject({ action: "create", reason: "money_in_as_income" });
    expect(plan.action === "create" && plan.transactions[0]).toMatchObject({ kind: "income", description: "Paycheck" });
  });

  it("a payback's description is the note typed in Venmo", () => {
    const plan = decide(ctxFor(venmoAlert(tx({ amount: -20, name: 'Jane Doe "Oil change"' })), VENMO_B, []));
    expect(plan.action === "create" && plan.transactions[0]).toMatchObject({ kind: "transfer", description: "Oil change" });
  });

  it("an Income payment the email already recorded isn't doubled by the feed line", () => {
    const emailed = row({ kind: "income", account: VENMO_A.id, category: "Income", eventKind: "payment_received", reviewStatus: "confirmed" });
    const plan = decide(
      ctxFor(venmoAlert(tx({ amount: -20, name: "Payment from Jane Doe" })), VENMO_A, [emailed], {
        merchant: rule({ moneyInAsIncome: true }),
      }),
    );
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("is the payback Venmo's email already recorded", () => {
    const emailed = row({ kind: "transfer", account: null, transferFrom: "Other", transferTo: VENMO_A.id, eventKind: "payment_received", reviewStatus: "confirmed" });
    const plan = decide(ctxFor(venmoAlert(tx({ amount: -20, name: "Payment from Jane Doe" })), VENMO_A, [emailed]));
    expect(plan).toMatchObject({ action: "duplicate", transactionId: "row-1" });
  });

  it("…and Venmo's email arriving after the feed line is a duplicate too", () => {
    const fed = row({
      kind: "transfer",
      account: null,
      transferFrom: "Other",
      transferTo: VENMO_A.id,
      eventKind: "payment_received",
      eventGmailMessageId: "plaid:vtx_0",
      eventMerchantKey: merchantKey("JANE DOE VENMO"),
      reviewStatus: "confirmed",
    });
    const receipt: ParsedAlert = {
      kind: "payment_received",
      amountCents: 2000,
      merchantRaw: "Jane Doe",
      counterparty: "Jane Doe",
      accountHint: {},
      occurredAt: null,
      occurredDate: DAY,
      isPending: false,
    };
    const plan = decide(ctxFor(receipt, VENMO_A, [fed], { parser: "venmo" }));
    expect(plan).toMatchObject({ action: "duplicate", reason: "recorded_by_bank_feed", transactionId: "row-1" });
  });
});

describe("Venmo ↔ bank, seen from both ends", () => {
  const cashOut = () => venmoAlert(tx({ name: "Standard transfer", amount: 100 }));

  it("Venmo's side first: waits for the bank", () => {
    const plan = decide(ctxFor(cashOut(), VENMO_B, []));
    expect(plan).toMatchObject({ action: "create", reason: "venmo_transfer_side_unknown" });
    if (plan.action !== "create") return;
    expect(plan.transactions[0]).toMatchObject({ kind: "transfer", transferFrom: VENMO_B.id, transferTo: null });
  });

  it("…and the bank's deposit days later completes it, not a second half", () => {
    const venmoHalf = row({
      id: "venmo-half",
      kind: "transfer",
      account: null,
      amountCents: 10000,
      transferFrom: VENMO_B.id,
      transferTo: null,
      eventKind: "transfer",
      eventMerchantKey: merchantKey("Venmo transfer"),
      occurredAt: "2026-11-10T12:00:00.000Z",
    });
    const deposit = plaidToAlert(
      tx({ account_id: "plaid_chk", amount: -100, name: "VENMO CASHOUT", merchant_name: "Venmo", original_description: "VENMO CASHOUT 1234567890" }),
      "depository",
    );
    if (!("alert" in deposit)) throw new Error("not an alert");
    const plan = decide(ctxFor(deposit.alert, CHECKING, [venmoHalf], { feedAccountId: "plaid_chk" }));
    expect(plan).toMatchObject({
      action: "link",
      transactionId: "venmo-half",
      update: { id: "venmo-half", transferTo: CHECKING.id, reviewStatus: "confirmed" },
    });
  });

  it("the bank's side first (two Venmo accounts): Venmo's line says which Venmo", () => {
    const bankHalf = row({
      id: "bank-half",
      kind: "transfer",
      account: null,
      amountCents: 10000,
      transferFrom: null,
      transferTo: CHECKING.id,
      eventKind: "payment_received",
      eventMerchantKey: merchantKey("VENMO CASHOUT 1234567890"),
    });
    const plan = decide(ctxFor(cashOut(), VENMO_B, [bankHalf]));
    expect(plan).toMatchObject({
      action: "link",
      transactionId: "bank-half",
      update: { id: "bank-half", transferFrom: VENMO_B.id, reviewStatus: "confirmed" },
    });
  });

  it("never fills a waiting transfer that isn't a Venmo one", () => {
    const otherHalf = row({
      id: "other-half",
      kind: "transfer",
      account: null,
      amountCents: 10000,
      transferFrom: null,
      transferTo: CHECKING.id,
      eventKind: "transfer",
      eventMerchantKey: merchantKey("ONLINE TRANSFER FROM SAVINGS"),
    });
    expect(decide(ctxFor(cashOut(), VENMO_B, [otherHalf])).action).toBe("create");
  });
});
