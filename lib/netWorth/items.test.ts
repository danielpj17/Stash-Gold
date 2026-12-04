import { describe, expect, it } from "vitest";
import type { FinancialAccount } from "@/lib/accounts";
import type { BankBalance } from "@/lib/plaid/balances";
import { accountBucket, buildNetWorthItems, summarizeNetWorth } from "@/lib/netWorth/items";

const account = (id: string, kind: string, name = id): FinancialAccount =>
  ({ id, name, kind, openingBalance: 0, isActive: true, isDefault: false, sortOrder: 0, isDeleted: false }) as unknown as FinancialAccount;

const bank = (balance: number, type: string, extra: Partial<BankBalance> = {}): BankBalance => ({
  balance,
  current: Math.abs(balance),
  available: null,
  limit: null,
  type,
  asOf: "2026-12-04T10:00:00.000Z",
  institution: "Bank",
  mask: "1234",
  stale: false,
  ...extra,
});

describe("accountBucket", () => {
  it("files by kind first", () => {
    expect(accountBucket("checking", null, false)).toEqual({ bucket: "cash", isCard: false });
    expect(accountBucket("savings", null, false)).toEqual({ bucket: "cash", isCard: false });
    expect(accountBucket("other", null, false)).toEqual({ bucket: "cash", isCard: false });
    expect(accountBucket("credit_card", null, false)).toEqual({ bucket: "liabilities", isCard: true });
    expect(accountBucket("brokerage", null, false)).toEqual({ bucket: "investments", isCard: false });
  });

  it("trusts what the bank says the account is", () => {
    expect(accountBucket("checking", { type: "credit" }, false)).toEqual({ bucket: "liabilities", isCard: true });
    expect(accountBucket("other", { type: "loan" }, false)).toEqual({ bucket: "liabilities", isCard: false });
    expect(accountBucket("other", { type: "investment" }, false)).toEqual({ bucket: "investments", isCard: false });
    expect(accountBucket("other", null, true)).toEqual({ bucket: "investments", isCard: false });
  });
});

describe("buildNetWorthItems", () => {
  const accounts = [account("chk", "checking", "Checking"), account("card", "credit_card", "Card"), account("fid", "other", "Fidelity")];
  const balances = { chk: 1000, card: -250.5, fid: 5000 };
  const bankBalances = { card: bank(-250.5, "credit"), fid: bank(5000, "investment") };

  it("counts every dollar once: the same total as the old page", () => {
    const items = buildNetWorthItems({
      accounts,
      balances,
      bankBalances,
      investments: [
        { accountId: "p1", name: "Roth", institution: "Fid", value: 2000, baseValue: 2000, valueAsOf: null, live: false, linkedAccountId: null },
        { accountId: "p2", name: "Brokerage", institution: "Fid", value: 5000, baseValue: 5000, valueAsOf: null, live: false, linkedAccountId: "fid" },
      ],
      manualAssets: [{ id: "car", name: "Car", value: 3000, category: "Vehicle" }],
      manualLiabilities: [{ id: "loan", name: "Loan", value: 1200, category: "Loan" }],
    });
    // Old: account balances + unlinked investments + manual assets − manual liabilities.
    const old = 1000 - 250.5 + 5000 + 2000 + 3000 - 1200;
    const t = summarizeNetWorth(items);
    expect(t.netWorth).toBe(old);
    expect(t.cash).toBe(1000);
    expect(t.investments).toBe(7000);
    expect(t.physical).toBe(3000);
    expect(t.liabilities).toBe(1450.5);
    expect(t.assets).toBe(11000);
    expect(t.netWorth).toBe(t.assets - t.liabilities);
    // The linked brokerage account isn't counted a second time.
    expect(items.filter((i) => i.bucket === "investments").map((i) => i.key)).toEqual(["acct:fid", "plaid:p1"]);
  });

  it("keeps the user's account order, then brokerage, then manual items", () => {
    const items = buildNetWorthItems({
      accounts,
      balances,
      investments: [{ accountId: "p1", name: "Roth", institution: null, value: 1, baseValue: 1, valueAsOf: null, live: false, linkedAccountId: null }],
      manualAssets: [{ id: "a", name: "A", value: 1, category: "Personal" }],
      manualLiabilities: [{ id: "l", name: "L", value: 1, category: "Loan" }],
    });
    expect(items.map((i) => i.key)).toEqual(["acct:chk", "acct:card", "acct:fid", "plaid:p1", "asset:a", "liability:l"]);
  });

  it("moves a linked account by live prices only where its balance is the brokerage's", () => {
    const live = (linkedAccountId: string) => ({
      accountId: "p",
      name: "x",
      institution: null,
      value: 5100,
      baseValue: 5000,
      valueAsOf: null,
      live: true,
      linkedAccountId,
    });
    const withBank = buildNetWorthItems({ accounts, balances, bankBalances, investments: [live("fid")] });
    expect(withBank.find((i) => i.key === "acct:fid")).toMatchObject({ value: 5100, source: "live" });
    const noBank = buildNetWorthItems({ accounts, balances, bankBalances: {}, investments: [live("fid")] });
    expect(noBank.find((i) => i.key === "acct:fid")).toMatchObject({ value: 5000, bucket: "investments" });
  });

  it("turns a manual liability around and flags manual credit cards", () => {
    const items = buildNetWorthItems({
      accounts: [],
      balances: {},
      manualLiabilities: [
        { id: "cc", name: "Visa", value: 300, category: "Credit Card" },
        { id: "m", name: "Mortgage", value: 100000, category: "Mortgage" },
      ],
    });
    expect(items.map((i) => [i.value, i.isCard])).toEqual([
      [-300, true],
      [-100000, false],
    ]);
  });

  it("subtracts card debt, not loans, from investable net worth", () => {
    const items = buildNetWorthItems({
      accounts,
      balances,
      bankBalances,
      manualLiabilities: [
        { id: "cc", name: "Visa", value: 100, category: "Credit Card" },
        { id: "m", name: "Car loan", value: 9000, category: "Loan" },
      ],
    });
    expect(summarizeNetWorth(items).investable).toBe(1000 + 5000 - 250.5 - 100);
  });

  it("says where each figure comes from", () => {
    const items = buildNetWorthItems({
      accounts: [account("chk", "checking"), account("sav", "savings"), account("cash", "cash")],
      balances: { chk: 1, sav: 2, cash: 3 },
      bankBalances: { chk: bank(1, "depository", { stale: true }) },
      statements: { sav: { daily: [["2026-11-30", 2]], lastDate: "2026-11-30", rowCount: 1, directionCheck: { agree: 0, disagree: 0 } } },
    });
    expect(items.map((i) => [i.source, i.asOf, i.stale])).toEqual([
      ["bank", "2026-12-04T10:00:00.000Z", true],
      ["statement", "2026-11-30", false],
      ["entries", null, false],
    ]);
  });
});
