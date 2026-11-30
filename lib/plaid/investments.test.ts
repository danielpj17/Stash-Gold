import { describe, expect, it } from "vitest";
import {
  holdingLabel,
  investmentAccountKind,
  investmentsStateForError,
  previousPrice,
  readHoldings,
  summarizeInvestments,
  type PlaidHoldingsResponse,
  type StoredInvestmentAccount,
  type StoredPrice,
} from "@/lib/plaid/investments";

// Made-up accounts and securities: nothing here is anyone's real portfolio.
const response: PlaidHoldingsResponse = {
  accounts: [
    {
      account_id: "acct-roth",
      type: "investment",
      balances: { current: 1530.5, available: null, limit: null, iso_currency_code: "USD" },
    },
    {
      account_id: "acct-hsa",
      type: "investment",
      balances: { current: 200, available: null, limit: null, iso_currency_code: "USD" },
    },
    {
      account_id: "acct-checking",
      type: "depository",
      balances: { current: 50, available: 50, limit: null, iso_currency_code: "USD" },
    },
  ],
  holdings: [
    {
      account_id: "acct-roth",
      security_id: "sec-fund",
      quantity: 10,
      institution_price: 100,
      institution_price_as_of: "2026-11-27",
      institution_value: 1000,
      cost_basis: 800,
      iso_currency_code: "USD",
    },
    {
      account_id: "acct-roth",
      security_id: "sec-etf",
      quantity: 2,
      institution_price: 250.25,
      institution_price_as_of: null,
      institution_price_datetime: "2026-11-27T21:00:00Z",
      institution_value: 500.5,
      cost_basis: null,
      iso_currency_code: "USD",
    },
    {
      account_id: "acct-roth",
      security_id: "sec-cash",
      quantity: 30,
      institution_price: 1,
      institution_value: 30,
      cost_basis: null,
      iso_currency_code: "USD",
    },
    {
      account_id: "acct-hsa",
      security_id: "sec-fund",
      quantity: 2,
      institution_price: 100,
      institution_price_as_of: "2026-11-27",
      institution_value: 200,
      cost_basis: 150,
      iso_currency_code: "USD",
    },
    // An account Stash doesn't know: left out.
    {
      account_id: "acct-unknown",
      security_id: "sec-fund",
      quantity: 1,
      institution_price: 100,
      institution_value: 100,
      cost_basis: 90,
      iso_currency_code: "USD",
    },
  ],
  securities: [
    { security_id: "sec-fund", name: "Example Total Market Fund", ticker_symbol: "EXTMF", type: "mutual fund" },
    { security_id: "sec-etf", name: "Example Growth ETF", ticker_symbol: " EXGR ", type: "etf" },
    { security_id: "sec-cash", name: "U S Dollar", ticker_symbol: "CUR:USD", type: "cash", is_cash_equivalent: true },
  ],
};

const known = new Set(["acct-roth", "acct-hsa", "acct-checking"]);

describe("readHoldings", () => {
  const read = readHoldings(response, { today: "2026-11-28", accountIds: known });

  it("keeps holdings of known accounts only, and dates each price", () => {
    expect(read.holdings).toHaveLength(4);
    const etf = read.holdings.find((h) => h.securityId === "sec-etf");
    expect(etf).toMatchObject({ priceDate: "2026-11-27", value: 500.5, costBasis: null });
    // No date from Plaid at all: the scope's today.
    expect(read.holdings.find((h) => h.securityId === "sec-cash")?.priceDate).toBe("2026-11-28");
  });

  it("dates an undated price by Plaid's close when they agree, never by a close that differs", () => {
    const undated = { ...response.holdings[0], institution_price_as_of: null, institution_price_datetime: null };
    const withClose = (close: number) =>
      readHoldings(
        {
          ...response,
          holdings: [undated],
          securities: [{ ...response.securities[0], close_price: close, close_price_as_of: "2026-11-27" }],
        },
        { today: "2026-11-29", accountIds: known },
      ).holdings[0].priceDate;
    expect(withClose(100)).toBe("2026-11-27"); // a Sunday fetch keeps Friday's date
    expect(withClose(99.5)).toBe("2026-11-29");
  });

  it("stores one price per security and tidies tickers", () => {
    expect(read.prices.find((p) => p.securityId === "sec-fund")).toEqual({
      securityId: "sec-fund",
      priceDate: "2026-11-27",
      price: 100,
    });
    expect(read.prices).toHaveLength(3);
    expect(read.securities.find((s) => s.securityId === "sec-etf")?.ticker).toBe("EXGR");
    expect(read.securities.find((s) => s.securityId === "sec-cash")?.isCash).toBe(true);
  });

  it("values each investment account from its holdings, cost basis only when every non-cash one has it", () => {
    expect(read.values).toEqual([
      { accountId: "acct-roth", valueDate: "2026-11-28", value: 1530.5, costBasis: null },
      { accountId: "acct-hsa", valueDate: "2026-11-28", value: 200, costBasis: 150 },
    ]);
  });

  it("merges two lines for one security in one account", () => {
    const twice = readHoldings(
      { ...response, holdings: [response.holdings[0], { ...response.holdings[0], quantity: 1, institution_value: 100, cost_basis: 50 }] },
      { today: "2026-11-28", accountIds: known },
    );
    expect(twice.holdings).toEqual([expect.objectContaining({ quantity: 11, value: 1100, costBasis: 850 })]);
  });

  it("falls back to the balance for an account with no holdings", () => {
    const empty = readHoldings({ ...response, holdings: [] }, { today: "2026-11-28", accountIds: known });
    expect(empty.values).toEqual([
      { accountId: "acct-roth", valueDate: "2026-11-28", value: 1530.5, costBasis: null },
      { accountId: "acct-hsa", valueDate: "2026-11-28", value: 200, costBasis: null },
    ]);
  });
});

describe("previousPrice", () => {
  const prices: StoredPrice[] = [
    { securityId: "a", priceDate: "2026-11-25", price: 10 },
    { securityId: "a", priceDate: "2026-11-26", price: 11 },
    { securityId: "a", priceDate: "2026-11-27", price: 12 },
    { securityId: "b", priceDate: "2026-11-26", price: 99 },
  ];

  it("is the latest price dated strictly before", () => {
    expect(previousPrice(prices, "a", "2026-11-27")?.price).toBe(11);
    expect(previousPrice(prices, "a", "2026-11-30")?.price).toBe(12); // Monday vs Friday
    expect(previousPrice(prices, "a", "2026-11-25")).toBeNull();
    expect(previousPrice(prices, "c", "2026-11-27")).toBeNull();
  });
});

describe("summarizeInvestments", () => {
  const read = readHoldings(response, { today: "2026-11-28", accountIds: known });
  const accounts: StoredInvestmentAccount[] = [
    {
      accountId: "acct-roth",
      itemId: "item",
      institution: "Example Brokerage",
      name: "ROTH IRA",
      mask: "0001",
      subtype: "roth",
      balance: 1530.5,
      balanceAsOf: "2026-11-28T08:00:00Z",
      linkedAccountId: "stash-brokerage",
    },
    {
      accountId: "acct-hsa",
      itemId: "item",
      institution: "Example Brokerage",
      name: "Health Savings Account",
      mask: "0002",
      subtype: "hsa",
      balance: null,
      balanceAsOf: null,
      linkedAccountId: null,
    },
  ];
  const securities = read.securities.map((s) => ({ ...s }));

  it("knows no day's change on the first day — never a guess", () => {
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices });
    expect(s.totals.dayChange).toBeNull();
    expect(s.accounts.every((a) => a.dayChange === null)).toBe(true);
    // Cash never moves.
    expect(s.accounts[0].holdings.find((h) => h.isCash)?.dayChange).toBe(0);
  });

  it("measures the day's change from each security's previous price", () => {
    const prices: StoredPrice[] = [
      ...read.prices,
      { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 },
      { securityId: "sec-etf", priceDate: "2026-11-26", price: 255.25 },
    ];
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    // fund: 10 × (100 − 98) = +20; etf: 2 × (250.25 − 255.25) = −10; cash 0.
    expect(roth.dayChange).toBe(10);
    expect(roth.changeSince).toBe("2026-11-26");
    expect(roth.dayChangePct).toBeCloseTo((10 / (1530.5 - 10)) * 100, 2);
    const hsa = s.accounts.find((a) => a.accountId === "acct-hsa")!;
    expect(hsa.dayChange).toBe(4); // 2 × (100 − 98)
    expect(s.totals.dayChange).toBe(14);
  });

  it("is unknown for an account while any moving holding's change is", () => {
    const prices: StoredPrice[] = [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }];
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices });
    expect(s.accounts.find((a) => a.accountId === "acct-roth")?.dayChange).toBeNull(); // the ETF has no previous price
    expect(s.accounts.find((a) => a.accountId === "acct-hsa")?.dayChange).toBe(4);
    expect(s.totals.dayChange).toBeNull();
  });

  it("uses the bank's balance as the value, else the holdings, and counts unlinked accounts for Net Worth", () => {
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices });
    expect(s.accounts.map((a) => [a.accountId, a.value])).toEqual([
      ["acct-roth", 1530.5],
      ["acct-hsa", 200],
    ]);
    expect(s.totals.value).toBe(1730.5);
    // The Roth feeds a Stash account, so Account Balances already counts it.
    expect(s.totals.unlinkedValue).toBe(200);
  });

  it("sums gain over holdings with a cost basis, and says when that's partial", () => {
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    // fund +200, cash 0; the ETF has no cost basis.
    expect(roth.gain).toBe(200);
    expect(roth.gainComplete).toBe(false);
    const hsa = s.accounts.find((a) => a.accountId === "acct-hsa")!;
    expect(hsa).toMatchObject({ gain: 50, gainComplete: true, costBasis: 150 });
    expect(hsa.gainPct).toBeCloseTo(33.33, 2);
    expect(s.totals.gain).toBe(250);
    // Largest holding first.
    expect(roth.holdings.map((h) => h.ticker)).toEqual(["EXTMF", "EXGR", "CUR:USD"]);
  });
});

describe("investmentsStateForError", () => {
  it("tells consent, unavailable, not-ready and sign-in apart", () => {
    expect(investmentsStateForError("ADDITIONAL_CONSENT_REQUIRED")).toBe("consent_required");
    expect(investmentsStateForError("ACCESS_NOT_GRANTED")).toBe("consent_required");
    expect(investmentsStateForError("PRODUCTS_NOT_SUPPORTED")).toBe("unavailable");
    expect(investmentsStateForError("NO_INVESTMENT_ACCOUNTS")).toBe("unavailable");
    expect(investmentsStateForError("PRODUCT_NOT_READY")).toBe("not_ready");
    expect(investmentsStateForError("ITEM_LOGIN_REQUIRED")).toBe("login_required");
    expect(investmentsStateForError("INTERNAL_SERVER_ERROR")).toBe("error");
    expect(investmentsStateForError(null)).toBe("error");
  });
});

describe("labels", () => {
  it("names account kinds and cash", () => {
    expect(investmentAccountKind("roth")).toBe("Roth IRA");
    expect(investmentAccountKind("hsa")).toBe("HSA");
    expect(investmentAccountKind("brokerage")).toBe("Brokerage");
    expect(investmentAccountKind("keogh")).toBe("Keogh");
    expect(investmentAccountKind(null)).toBe("Investment");
    expect(holdingLabel({ ticker: "CUR:USD", isCash: true, name: "U S Dollar" })).toBe("Cash");
    expect(holdingLabel({ ticker: "SPAXX", isCash: true, name: "Money market" })).toBe("SPAXX");
    expect(holdingLabel({ ticker: null, isCash: false, name: "Example Bond" })).toBe("Example Bond");
  });
});
