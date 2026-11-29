import { describe, expect, it } from "vitest";
import { stashKindForPlaid, suggestAccountName, type PlaidAccountInfo } from "@/lib/plaid/newAccount";

const acct = (over: Partial<PlaidAccountInfo>): PlaidAccountInfo => ({
  institutionName: "Wells Fargo",
  name: "Everyday Checking",
  officialName: null,
  mask: "1234",
  type: "depository",
  subtype: "checking",
  ...over,
});

describe("stashKindForPlaid", () => {
  it("maps Plaid's types onto Stash's kinds", () => {
    expect(stashKindForPlaid("depository", "checking")).toBe("checking");
    expect(stashKindForPlaid("depository", "savings")).toBe("savings");
    expect(stashKindForPlaid("depository", "money market")).toBe("savings");
    expect(stashKindForPlaid("depository", "paypal")).toBe("checking");
    expect(stashKindForPlaid("credit", "credit card")).toBe("credit_card");
    expect(stashKindForPlaid("investment", "brokerage")).toBe("brokerage");
    expect(stashKindForPlaid("loan", "mortgage")).toBe("other");
    expect(stashKindForPlaid(null, null)).toBe("other");
  });
});

describe("suggestAccountName", () => {
  it("puts the bank in front of the account's own name", () => {
    expect(suggestAccountName(acct({}), [])).toBe("Wells Fargo Everyday Checking");
  });

  it("doesn't repeat a bank the name already says", () => {
    expect(suggestAccountName(acct({ institutionName: "Chase", name: "Chase Freedom" }), [])).toBe("Chase Freedom");
    expect(suggestAccountName(acct({ institutionName: "Venmo", name: "Venmo" }), [])).toBe("Venmo");
  });

  it("tidies an all-caps name but leaves mixed case alone", () => {
    expect(suggestAccountName(acct({ institutionName: "Chase", name: "TOTAL CHECKING" }), [])).toBe(
      "Chase Total Checking",
    );
    expect(suggestAccountName(acct({ institutionName: "Capital One", name: "SavorOne" }), [])).toBe(
      "Capital One SavorOne",
    );
  });

  it("falls back to the official name, then the subtype", () => {
    expect(suggestAccountName(acct({ name: null, officialName: "Way2Save Savings" }), [])).toBe(
      "Wells Fargo Way2Save Savings",
    );
    expect(suggestAccountName(acct({ name: null, officialName: null, subtype: "savings" }), [])).toBe(
      "Wells Fargo Savings",
    );
  });

  it("adds the last four, then a number, when the name is taken (any case)", () => {
    const taken = ["wells fargo everyday checking"];
    expect(suggestAccountName(acct({}), taken)).toBe("Wells Fargo Everyday Checking ••1234");
    expect(suggestAccountName(acct({}), [...taken, "Wells Fargo Everyday Checking ••1234"])).toBe(
      "Wells Fargo Everyday Checking ••1234 2",
    );
    expect(suggestAccountName(acct({ mask: null }), taken)).toBe("Wells Fargo Everyday Checking 2");
  });

  it("never picks a name reserved for transfers", () => {
    expect(suggestAccountName(acct({ institutionName: null, name: "Cash", mask: "9876" }), [])).toBe("Cash ••9876");
    expect(suggestAccountName(acct({ institutionName: null, name: "Other", mask: null }), [])).toBe("Other 2");
  });

  it("stays within 60 characters, suffix included", () => {
    const long = "A".repeat(10) + " " + "Premier Rewards Signature Visa Infinite Card Account".repeat(2);
    const name = suggestAccountName(acct({ name: long }), []);
    expect(name.length).toBeLessThanOrEqual(60);
    const second = suggestAccountName(acct({ name: long }), [name]);
    expect(second.length).toBeLessThanOrEqual(60);
    expect(second.endsWith(" ••1234")).toBe(true);
  });
});
