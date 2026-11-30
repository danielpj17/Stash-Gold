import { describe, expect, it } from "vitest";
import { outcomeOf, tallyCoverage, tallyEvents, type CoverageRow } from "@/lib/syncStatus";
import { pickBankBalances, toStashSign, type StoredBalanceRow } from "@/lib/plaid/balances";

describe("sync status: event outcomes", () => {
  it("counts a shadow event as what it would have done", () => {
    expect(outcomeOf("shadow", "created")).toBe("added");
    expect(outcomeOf("shadow", "duplicate")).toBe("matched");
    expect(outcomeOf("followup", null)).toBe("matched");
    expect(outcomeOf("unparsed", null)).toBe("problem");
    expect(outcomeOf("received", null)).toBe("waiting");
  });

  it("splits events by account and source, keeping the latest time", () => {
    const t = tallyEvents([
      { account_id: "a", is_feed: false, status: "created", would_be: null, n: 3, last_at: "2026-11-20T10:00:00Z" },
      { account_id: "a", is_feed: false, status: "duplicate", would_be: null, n: "2", last_at: "2026-11-22T10:00:00Z" },
      { account_id: "a", is_feed: true, status: "shadow", would_be: "created", n: 4, last_at: "2026-11-21T10:00:00Z" },
      { account_id: null, is_feed: false, status: "unparsed", would_be: null, n: 1, last_at: "2026-11-19T10:00:00Z" },
    ]);
    expect(t.byAccount.a.email).toMatchObject({ total: 5, added: 3, matched: 2, lastAt: "2026-11-22T10:00:00.000Z" });
    expect(t.byAccount.a.plaid).toMatchObject({ total: 4, added: 4, shadow: 4 });
    expect(t.unassigned.email).toMatchObject({ total: 1, problem: 1 });
  });
});

describe("sync status: who reported each transaction", () => {
  const NOW = Date.parse("2026-11-29T12:00:00Z");
  const row = (over: Partial<CoverageRow>): CoverageRow => ({
    account: "card",
    transfer_from: null,
    transfer_to: null,
    occurred_at: "2026-11-15T12:00:00Z",
    source: "email",
    by_email: true,
    by_plaid: false,
    ...over,
  });
  const ids = new Set(["card", "checking"]);

  it("sorts rows into both / email only / bank feed only / hand-entered", () => {
    const c = tallyCoverage(
      [
        row({ by_plaid: true }),
        row({}),
        row({ by_email: false, by_plaid: true }),
        row({ source: "manual", by_email: false, by_plaid: true }),
      ],
      ids,
      {},
      NOW,
    );
    expect(c.card).toEqual({ both: 1, emailOnly: 1, plaidOnly: 1, handConfirmed: 1, emailUnconfirmed: 0 });
  });

  it("flags an alert the bank feed never confirmed — only past the posting grace and the connection day", () => {
    const c = tallyCoverage(
      [
        row({ occurred_at: "2026-11-15T12:00:00Z" }), // old enough, after the connection day: flagged
        row({ occurred_at: "2026-11-27T12:00:00Z" }), // may not have posted yet
        row({ occurred_at: "2026-11-01T12:00:00Z" }), // before the connection day
      ],
      ids,
      { card: "2026-11-10" },
      NOW,
    );
    expect(c.card).toMatchObject({ emailOnly: 3, emailUnconfirmed: 1 });
  });

  it("counts a transfer on both of its accounts, and never on an outside label", () => {
    const c = tallyCoverage(
      [row({ account: null, transfer_from: "checking", transfer_to: "card", by_plaid: true }), row({ account: null, transfer_from: "Other", transfer_to: "checking" })],
      ids,
      {},
      NOW,
    );
    expect(c.card.both).toBe(1);
    expect(c.checking).toMatchObject({ both: 1, emailOnly: 1 });
    expect(c.Other).toBeUndefined();
  });
});

describe("bank balances", () => {
  const base: StoredBalanceRow = {
    financial_account_id: "card",
    type: "credit",
    balance_current: "412.50",
    balance_available: "3587.50",
    balance_limit: "4000",
    balance_currency: "USD",
    balance_as_of: "2026-11-29T08:00:00Z",
    institution_name: "Example Bank",
    mask: "4821",
  };
  const NOW = Date.parse("2026-11-29T12:00:00Z");

  it("turns what a card owes into a negative balance, and keeps a bank's positive", () => {
    expect(toStashSign("credit", 412.5)).toBe(-412.5);
    expect(toStashSign("loan", 1000)).toBe(-1000);
    expect(toStashSign("depository", 1250.1)).toBe(1250.1);
    expect(toStashSign("depository", -20)).toBe(-20); // overdrawn
  });

  it("keeps the fresher figure when one account is fed twice, and marks old ones stale", () => {
    const picked = pickBankBalances(
      [
        base,
        { ...base, balance_current: "400", balance_as_of: "2026-11-28T08:00:00Z" },
        { ...base, financial_account_id: "checking", type: "depository", balance_current: "900", balance_as_of: "2026-11-20T08:00:00Z" },
      ],
      NOW,
    );
    expect(picked.card).toMatchObject({ balance: -412.5, current: 412.5, stale: false, institution: "Example Bank" });
    expect(picked.checking).toMatchObject({ balance: 900, stale: true });
  });

  it("adds up a connection's accounts that feed one Stash account, as fresh as the oldest", () => {
    const brokerage = { ...base, type: "investment", plaid_item_id: "item-1", financial_account_id: "brokerage" };
    const picked = pickBankBalances(
      [
        { ...brokerage, account_id: "roth", balance_current: "1000.10", balance_as_of: "2026-11-29T08:00:00Z" },
        { ...brokerage, account_id: "hsa", balance_current: "250.25", balance_as_of: "2026-11-28T20:00:00Z" },
        // The same account repeated is one figure, not two.
        { ...brokerage, account_id: "hsa", balance_current: "250.25", balance_as_of: "2026-11-28T20:00:00Z" },
      ],
      NOW,
    );
    expect(picked.brokerage).toMatchObject({
      balance: 1250.35,
      current: 1250.35,
      type: "investment",
      asOf: "2026-11-28T20:00:00.000Z",
      mask: null,
      stale: false,
    });
  });

  it("still keeps the fresher connection when one card comes through two logins", () => {
    const picked = pickBankBalances(
      [
        { ...base, plaid_item_id: "login-a", account_id: "a1", balance_current: "400", balance_as_of: "2026-11-28T08:00:00Z" },
        { ...base, plaid_item_id: "login-b", account_id: "b1", balance_current: "412.50", balance_as_of: "2026-11-29T08:00:00Z" },
      ],
      NOW,
    );
    expect(picked.card).toMatchObject({ balance: -412.5, mask: "4821" });
  });

  it("leaves out an unpicked account, a missing figure and a foreign currency", () => {
    const picked = pickBankBalances(
      [
        { ...base, financial_account_id: null },
        { ...base, financial_account_id: "a", balance_current: null },
        { ...base, financial_account_id: "b", balance_currency: "CAD" },
      ],
      NOW,
    );
    expect(picked).toEqual({});
  });
});
