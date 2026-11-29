import { describe, expect, it } from "vitest";
import { plaidToAlert, type PlaidTransaction } from "@/lib/plaid/toAlert";

// Descriptions are invented, in the shapes real statements use. The repo is
// public: no real merchant ids, account numbers or names go in here.
function tx(over: Partial<PlaidTransaction>): PlaidTransaction {
  return {
    transaction_id: "tx_1",
    account_id: "acct_1",
    amount: 12.34,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    date: "2026-11-20",
    authorized_date: "2026-11-19",
    name: "Example Coffee",
    merchant_name: "Example Coffee",
    original_description: "PURCHASE AUTHORIZED ON 11/19 EXAMPLE COFFEE 01234 SPRINGFIELD IL S123456789012 CARD 1234",
    pending: false,
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" },
    ...over,
  };
}

function alertOf(t: PlaidTransaction, type: string | null = "depository") {
  const line = plaidToAlert(t, type);
  if (!("alert" in line)) throw new Error(`expected an alert, got ${JSON.stringify(line)}`);
  return line;
}

describe("plaidToAlert", () => {
  it("reads a debit card purchase as a posted expense line, dated by its authorization", () => {
    const { alert, merchantRaws } = alertOf(tx({}));
    expect(alert).toMatchObject({
      kind: "posted",
      amountCents: 1234,
      occurredDate: "2026-11-19",
      isPending: false,
      postedSummary: true,
    });
    // The bank's own words first (what alerts and merchant rules saw), then Plaid's clean name.
    expect(merchantRaws[0]).toMatch(/^PURCHASE AUTHORIZED ON/);
    expect(merchantRaws).toContain("Example Coffee");
  });

  it("falls back to the posted date when there is no authorization date", () => {
    expect(alertOf(tx({ authorized_date: null })).alert.occurredDate).toBe("2026-11-20");
  });

  it("reads a pending line as an authorization — an alert at the swipe", () => {
    const { alert } = alertOf(tx({ pending: true, authorized_date: null }));
    expect(alert).toMatchObject({ kind: "purchase", isPending: true, postedSummary: true, amountCents: 1234 });
  });

  it("reads a pending Zelle to a person as an authorization too", () => {
    const { alert } = alertOf(tx({ pending: true, amount: 40, original_description: "ZELLE TO PAT PUBLIC ON 11/19 REF # PP0ABCDEF1" }));
    expect(alert).toMatchObject({ kind: "purchase", isPending: true, merchantRaw: "Zelle to PAT PUBLIC" });
  });

  it("leaves a non-USD line for a person", () => {
    expect(plaidToAlert(tx({ iso_currency_code: "EUR" }), "depository")).toEqual({ unparsed: "plaid_not_usd" });
  });

  it("reads money in to checking as a deposit (Income), named by its source", () => {
    const { alert } = alertOf(
      tx({
        amount: -1500,
        original_description: "EXAMPLE CO PAYROLL 261120 0000 PAT Q PUBLIC",
        merchant_name: null,
        personal_finance_category: { primary: "INCOME", detailed: "INCOME_WAGES" },
      }),
    );
    expect(alert.kind).toBe("payment_received");
    expect(alert.amountCents).toBe(150000);
  });

  it("reads money back on a card as a refund", () => {
    const { alert } = alertOf(
      tx({ amount: -20, original_description: "EXAMPLE STORE RETURN", personal_finance_category: { primary: "GENERAL_MERCHANDISE", detailed: "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE" } }),
      "credit",
    );
    expect(alert.kind).toBe("refund");
  });

  it("reads checking's side of a card payment as a transfer out", () => {
    const { alert } = alertOf(
      tx({ amount: 250, original_description: "CAPITAL ONE ONLINE PMT CA1234567890 PAT Q PUBLIC", personal_finance_category: null }),
    );
    expect(alert).toMatchObject({ kind: "transfer", transferDirection: "out" });
  });

  it("reads the card's own payment-received line as a transfer in", () => {
    const { alert } = alertOf(
      tx({
        amount: -250,
        original_description: "AUTOPAY PAYMENT - THANK YOU",
        personal_finance_category: { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" },
      }),
      "credit",
    );
    expect(alert).toMatchObject({ kind: "transfer", transferDirection: "in" });
  });

  it("names the other account of an online transfer by its last four", () => {
    const { alert } = alertOf(
      tx({ amount: 100, original_description: "ONLINE TRANSFER TO EXAMPLE SAVINGS XXXXXX9876 REF #IB0ABCDE12", personal_finance_category: null }),
    );
    expect(alert).toMatchObject({ kind: "transfer", transferDirection: "out", fundingSource: { last4: "9876" } });
  });

  it("treats Plaid's account-transfer category as a transfer even in other banks' wording", () => {
    const { alert } = alertOf(
      tx({
        amount: -300,
        original_description: "Deposit from Example Savings",
        personal_finance_category: { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" },
      }),
    );
    expect(alert).toMatchObject({ kind: "transfer", transferDirection: "in" });
  });

  it("reads rewards as a transfer from Other", () => {
    const { alert } = alertOf(tx({ amount: -25, original_description: "REDEMPTION CREDIT CASH BACK REWARDS", personal_finance_category: null }));
    expect(alert).toMatchObject({ kind: "transfer", transferDirection: "in", externalFrom: "Other" });
  });

  it("reads Zelle to a person as an expense and from a person as a transfer from Other", () => {
    const to = alertOf(tx({ amount: 40, original_description: "ZELLE TO PAT PUBLIC ON 11/19 REF # PP0ABCDEF1" })).alert;
    expect(to).toMatchObject({ kind: "posted", merchantRaw: "Zelle to PAT PUBLIC", counterparty: "PAT PUBLIC" });
    const from = alertOf(tx({ amount: -40, original_description: "ZELLE FROM PAT PUBLIC ON 11/19 REF # PP0ABCDEF2" })).alert;
    expect(from).toMatchObject({ kind: "transfer", transferDirection: "in", externalFrom: "Other" });
  });

  it("keeps a Venmo line a plain money-out line, so decide() makes it a Venmo transfer", () => {
    const { alert, merchantRaws } = alertOf(
      tx({
        amount: 30,
        original_description: "VENMO PAYMENT 1234567890 PAT Q PUBLIC",
        merchant_name: "Venmo",
        personal_finance_category: { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" },
      }),
    );
    expect(alert.kind).toBe("posted");
    expect(merchantRaws).toHaveLength(1);
  });

  it("reads a Venmo cash-out into checking as money in", () => {
    const { alert } = alertOf(tx({ amount: -30, original_description: "VENMO CASHOUT 1234567890", merchant_name: "Venmo" }));
    expect(alert.kind).toBe("payment_received");
  });

  it("uses Plaid's name when there is no original description", () => {
    const { alert } = alertOf(tx({ original_description: null, name: "Example Grocer" }));
    expect(alert.merchantRaw).toBe("Example Grocer");
  });
});
