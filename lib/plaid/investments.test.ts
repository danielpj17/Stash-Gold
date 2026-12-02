import { describe, expect, it } from "vitest";
import {
  CASH_LINE_ID,
  holdingLabel,
  investmentAccountKind,
  investmentsStateForError,
  previousPrice,
  readHoldings,
  summarizeInvestments,
  todayWithExtended,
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

  it("dates a price that IS Plaid's close by that close, over the pull date Plaid stamps on it", () => {
    const stamped = { ...response.holdings[0], institution_price_as_of: "2026-11-30" }; // Monday's pull
    const dated = (close: number) =>
      readHoldings(
        {
          ...response,
          holdings: [stamped],
          securities: [{ ...response.securities[0], close_price: close, close_price_as_of: "2026-11-27" }],
        },
        { today: "2026-11-30", accountIds: known },
      ).holdings[0].priceDate;
    expect(dated(100)).toBe("2026-11-27"); // Friday's close, not Monday's price
    expect(dated(101)).toBe("2026-11-30"); // a different price: the brokerage's own date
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

  it("keeps Plaid's earlier dated close as a previous price, never a same-day or later one", () => {
    const withCloses = readHoldings(
      {
        ...response,
        securities: [
          { ...response.securities[0], close_price: 98, close_price_as_of: "2026-11-26" }, // before 11-27: kept
          { ...response.securities[1], close_price: 250.25, close_price_as_of: "2026-11-27" }, // same day: not an earlier price
        ],
      },
      { today: "2026-11-28", accountIds: known },
    );
    expect(withCloses.closes).toEqual([{ securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }]);
    expect(read.closes).toEqual([]);
  });

  it("values an account by its balance when that covers cash the holdings leave out", () => {
    const withCash = readHoldings(
      {
        ...response,
        accounts: [{ ...response.accounts[1], balances: { ...response.accounts[1].balances, current: 260 } }],
      },
      { today: "2026-11-28", accountIds: known },
    );
    // 200 in holdings (basis 150) + 60 of cash (basis 60).
    expect(withCash.values).toEqual([{ accountId: "acct-hsa", valueDate: "2026-11-28", value: 260, costBasis: 210 }]);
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

  it("makes a listed money market and the unlisted balance ONE Cash line, always last", () => {
    // SPAXX listed as a plain mutual fund (not flagged), $40, and the balance
    // is $50 more than everything listed.
    const res: PlaidHoldingsResponse = {
      accounts: [{ ...response.accounts[1], balances: { ...response.accounts[1].balances, current: 290 } }],
      holdings: [
        response.holdings[3], // EXTMF, $200
        { account_id: "acct-hsa", security_id: "sec-mm", quantity: 40, institution_price: 1, institution_value: 40,
          cost_basis: 40, iso_currency_code: "USD" },
      ],
      securities: [
        response.securities[0],
        { security_id: "sec-mm", name: "Example Government Money Market", ticker_symbol: "SPAXX", type: "mutual fund" },
      ],
    };
    const r = readHoldings(res, { today: "2026-11-28", accountIds: known });
    expect(r.securities.find((x) => x.securityId === "sec-mm")?.isCash).toBe(true);
    const s = summarizeInvestments({ accounts: [{ ...accounts[1], balance: 290 }], holdings: r.holdings, securities: r.securities, prices: r.prices });
    const lines = s.accounts[0].holdings;
    expect(lines.map((h) => [holdingLabel(h), h.value])).toEqual([
      ["EXTMF", 200],
      ["Cash", 90],
    ]);
    expect(lines[1]).toMatchObject({ securityId: CASH_LINE_ID, ticker: "SPAXX" });
  });

  it("adds a Cash line for the balance the holdings don't list", () => {
    const s = summarizeInvestments({
      accounts: [{ ...accounts[1], balance: 260 }],
      holdings: read.holdings,
      securities,
      prices: [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }],
    });
    const hsa = s.accounts[0];
    expect(hsa.value).toBe(260);
    const cash = hsa.holdings.find((h) => h.securityId === CASH_LINE_ID);
    expect(cash).toMatchObject({ value: 60, gain: 0, dayChange: 0, isCash: true, ticker: null });
    expect(holdingLabel(cash!)).toBe("Cash");
    expect(hsa.holdings.reduce((sum, h) => sum + (h.value ?? 0), 0)).toBe(260);
    expect(hsa.holdings[hsa.holdings.length - 1].securityId).toBe(CASH_LINE_ID);
    // Cash doesn't move: the day's change is the fund's alone, as a share of the whole.
    expect(hsa.dayChange).toBe(4);
    expect(hsa.dayChangePct).toBeCloseTo((4 / 256) * 100, 2);
    expect(hsa).toMatchObject({ gain: 50, gainComplete: true });
  });

  it("reprices a live-quoted ETF: value, today from its previous close, total — cash and mutual funds untouched", () => {
    const prices: StoredPrice[] = [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }];
    const live = {
      EXGR: {
        symbol: "EXGR",
        price: 260,
        priceAsOf: "2026-12-01T15:00:00Z",
        source: "iex" as const,
        sessionDate: "2026-12-01",
        prevClose: 255,
        prevSessionDate: "2026-11-30",
      },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices, live });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    const etf = roth.holdings.find((h) => h.ticker === "EXGR")!;
    expect(etf).toMatchObject({
      price: 260,
      value: 520,
      dayChange: 10, // 2 × (260 − 255)
      changeSince: "2026-11-30",
      priceSource: "iex",
      priceAsOf: "2026-12-01T15:00:00Z",
      priceDate: "2026-12-01",
    });
    expect(etf.dayChangePct).toBeCloseTo((5 / 255) * 100, 2);
    // The balance moves by exactly the ETF's move off the brokerage's price.
    expect(roth.value).toBe(1530.5 + (520 - 500.5));
    expect(roth.baseValue).toBe(1530.5);
    expect(roth.live).toBe(true);
    // The mutual fund keeps its brokerage price (unchanged for the live
    // session until its NAV is out); cash stays $30.
    expect(roth.holdings.find((h) => h.ticker === "EXTMF")).toMatchObject({ price: 100, priceSource: "brokerage", dayChange: 0 });
    expect(roth.holdings.find((h) => h.securityId === CASH_LINE_ID)?.value).toBe(30);
    expect(roth.dayChange).toBe(10);
    // Linked to a Stash account, so not added to net worth again.
    expect(s.totals.unlinkedValue).toBe(200);
    expect(s.accounts.find((a) => a.accountId === "acct-hsa")?.live).toBe(false);
  });

  it("shows a mutual fund not yet priced for the live session as unchanged today, not an older day's move", () => {
    // The fund's brokerage price is from 11-27 (with an 11-26 price before it);
    // the ETF trades live in the 12-01 session.
    const prices: StoredPrice[] = [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }];
    const live = {
      EXGR: {
        symbol: "EXGR",
        price: 260,
        priceAsOf: "2026-12-01T15:00:00Z",
        source: "iex" as const,
        sessionDate: "2026-12-01",
        prevClose: 255,
        prevSessionDate: "2026-11-30",
      },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices, live });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    expect(roth.holdings.find((h) => h.ticker === "EXTMF")).toMatchObject({ dayChange: 0, pendingToday: true, changeSince: null });
    expect(roth.dayChange).toBe(10); // the ETF's move alone
    // An account with nothing live keeps its own (brokerage) day.
    expect(s.accounts.find((a) => a.accountId === "acct-hsa")?.dayChange).toBe(4);
  });

  it("leaves today unknown when a live quote has no previous close", () => {
    const live = {
      EXGR: { symbol: "EXGR", price: 260, priceAsOf: null, source: "close" as const, sessionDate: "2026-11-30", prevClose: null, prevSessionDate: null },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices, live });
    const etf = s.accounts.find((a) => a.accountId === "acct-roth")!.holdings.find((h) => h.ticker === "EXGR")!;
    expect(etf).toMatchObject({ value: 520, dayChange: null, changeSince: null, priceSource: "close" });
  });

  it("keeps after-hours trading apart: never in value or dayChange", () => {
    const prices: StoredPrice[] = [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }];
    const live = {
      EXGR: {
        symbol: "EXGR",
        price: 260,
        priceAsOf: null,
        source: "close" as const,
        sessionDate: "2026-12-01",
        prevClose: 255,
        prevSessionDate: "2026-11-30",
        extended: { session: "post" as const, price: 262.6, asOf: "2026-12-02T00:44:00Z" },
      },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices, live });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    const etf = roth.holdings.find((h) => h.ticker === "EXGR")!;
    // Value and today stay at the official close…
    expect(etf).toMatchObject({ price: 260, value: 520, dayChange: 10 });
    expect(roth.value).toBe(1530.5 + (520 - 500.5));
    // …and after hours is its own figure: 2 × (262.60 − 260).
    expect(etf.extended).toMatchObject({ session: "post", price: 262.6, change: 5.2 });
    expect(etf.extended?.changePct).toBeCloseTo(1, 2);
    expect(roth.extended).toMatchObject({ session: "post", change: 5.2, asOf: "2026-12-02T00:44:00Z" });
    expect(roth.extended?.changePct).toBeCloseTo((5.2 / roth.value!) * 100, 2);
    // Holdings that haven't traded since the close (the fund, cash) add nothing; nor does an account without any.
    expect(roth.holdings.filter((h) => h.extended).length).toBe(1);
    expect(s.accounts.find((a) => a.accountId === "acct-hsa")?.extended).toBeNull();
    expect(s.totals.extended).toMatchObject({ session: "post", change: 5.2 });
    expect(s.totals.value).toBe(1530.5 + 19.5 + 200);
    // Net Worth's "Today" folds it in: 2 × (262.60 − 255), against the previous close.
    const today = todayWithExtended(etf, false);
    expect(today.change).toBe(15.2);
    expect(today.pct).toBeCloseTo(((262.6 - 255) / 255) * 100, 2);
    expect(todayWithExtended(s.accounts.find((a) => a.accountId === "acct-hsa")!, false)).toEqual({
      change: s.accounts.find((a) => a.accountId === "acct-hsa")!.dayChange,
      pct: s.accounts.find((a) => a.accountId === "acct-hsa")!.dayChangePct,
    });
  });

  it("folds trading into today: after hours adds to the session's move, pre-market replaces yesterday's", () => {
    const row = { value: 1000, dayChange: 20, dayChangePct: 2.04, extended: { change: 5 } };
    expect(todayWithExtended(row, false)).toEqual({ change: 25, pct: 2.55 }); // 25 / 980
    // Before the open, the session's +20 was yesterday: today is only the +5 since that close.
    expect(todayWithExtended(row, true)).toEqual({ change: 5, pct: 0.5 });
    // Nothing traded before the open on this row: unchanged today.
    expect(todayWithExtended({ ...row, extended: null }, true)).toEqual({ change: 0, pct: 0 });
    // An unknown day's move stays unknown after hours.
    expect(todayWithExtended({ ...row, dayChange: null }, false)).toEqual({ change: null, pct: null });
  });

  it("fills Fidelity's position columns: last price change, percent of account, average cost, 52-week range", () => {
    const prices: StoredPrice[] = [...read.prices, { securityId: "sec-fund", priceDate: "2026-11-26", price: 98 }];
    const live = {
      EXGR: {
        symbol: "EXGR",
        price: 260,
        priceAsOf: "2026-12-01T15:00:00Z",
        source: "iex" as const,
        sessionDate: "2026-12-01",
        prevClose: 255.5,
        prevSessionDate: "2026-11-30",
        range52: { low: 200, high: 270 },
      },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices, live });
    const roth = s.accounts.find((a) => a.accountId === "acct-roth")!;
    const etf = roth.holdings.find((h) => h.ticker === "EXGR")!;
    expect(etf).toMatchObject({ priceChange: 4.5, range52: { low: 200, high: 270 }, averageCost: null }); // no cost basis
    const fund = roth.holdings.find((h) => h.ticker === "EXTMF")!;
    // Pending its NAV for the live session: unchanged, like today's gain.
    expect(fund).toMatchObject({ priceChange: 0, averageCost: 80 }); // 800 paid for 10 shares
    expect(fund.range52 ?? null).toBeNull(); // no provider range for a mutual fund
    // Each line's share of the account adds up to the whole.
    expect(roth.holdings.reduce((sum, h) => sum + (h.percentOfAccount ?? 0), 0)).toBeCloseTo(100, 1);
    expect(etf.percentOfAccount).toBeCloseTo((520 / roth.value!) * 100, 2);
    const hsa = s.accounts.find((a) => a.accountId === "acct-hsa")!;
    expect(hsa.holdings[0]).toMatchObject({ priceChange: 2, percentOfAccount: 100 }); // brokerage price: 100 vs 98
  });

  it("ignores an extended trade on a quote that isn't a close, and has none without live quotes", () => {
    const live = {
      EXGR: {
        symbol: "EXGR",
        price: 260,
        priceAsOf: "2026-12-01T15:00:00Z",
        source: "iex" as const,
        sessionDate: "2026-12-01",
        prevClose: 255,
        prevSessionDate: "2026-11-30",
        extended: { session: "pre" as const, price: 250, asOf: "2026-12-01T13:00:00Z" },
      },
    };
    const s = summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices, live });
    expect(s.accounts.find((a) => a.accountId === "acct-roth")?.extended).toBeNull();
    expect(s.totals.extended).toBeNull();
    expect(summarizeInvestments({ accounts, holdings: read.holdings, securities, prices: read.prices }).totals.extended).toBeNull();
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
    // Largest holding first, Cash last (a CUR:USD line isn't a ticker worth showing).
    expect(roth.holdings.map((h) => holdingLabel(h))).toEqual(["EXTMF", "EXGR", "Cash"]);
    expect(roth.holdings[2]).toMatchObject({ securityId: CASH_LINE_ID, ticker: null, value: 30 });
    // Against what the invested positions cost: cash isn't in the base.
    expect(roth.costBasis).toBe(800);
    expect(s.totals.gainPct).toBeCloseTo((250 / (800 + 150)) * 100, 2);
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
    expect(holdingLabel({ ticker: "SPAXX", isCash: true, name: "Money market" })).toBe("Cash");
    expect(holdingLabel({ ticker: null, isCash: false, name: "Example Bond" })).toBe("Example Bond");
  });
});
