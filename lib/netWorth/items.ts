/**
 * Net Worth's buckets — PURE, shared by the page (live prices folded in) and
 * the daily snapshot (lib/netWorth/server.ts), so the two can't disagree
 * about what counts where.
 *
 * Every dollar the old page counted is counted once, in exactly one bucket:
 *
 * - each Stash account's computed balance (`computeAccountBalances`) — Cash &
 *   Bank, Investments or Liabilities by its kind and what its bank reports;
 * - each investment account a bank connection feeds that NO Stash account
 *   counts (`/api/investments`, `linkedAccountId` null) — Investments;
 * - manual assets — Physical Assets; manual liabilities — Liabilities.
 *
 * An item's `value` is its contribution to net worth: what you own is
 * positive, what you owe negative (a card's Stash balance already is, a
 * manual liability's stored value is turned around). Net worth is their sum,
 * exactly as before.
 */
import type { AccountKind, FinancialAccount } from "@/lib/accounts";
import type { BankBalance } from "@/lib/plaid/balances";
import type { StatementSummary } from "@/lib/statementBalances";

export type NetWorthBucket = "cash" | "investments" | "physical" | "liabilities";

export const NET_WORTH_BUCKETS: readonly NetWorthBucket[] = ["cash", "investments", "physical", "liabilities"];

export const BUCKET_LABELS: Record<NetWorthBucket, string> = {
  cash: "Cash & Bank",
  investments: "Investments",
  physical: "Physical Assets",
  liabilities: "Liabilities",
};

/** Where an item's figure comes from, for its "updated" line. */
export type NetWorthSource =
  | "bank" // what the bank says, through Plaid
  | "live" // the brokerage's figure moved by live prices
  | "brokerage" // an unlinked investment account, as the brokerage last said
  | "statement" // built from uploaded statements
  | "entries" // built from logged entries alone
  | "manual"; // typed in under Physical Assets / Liabilities

export type NetWorthItem = {
  /** `acct:<id>`, `plaid:<plaid account id>`, `asset:<id>` or `liability:<id>`: stable across days. */
  key: string;
  bucket: NetWorthBucket;
  name: string;
  /** Contribution to net worth: owned +, owed −. */
  value: number;
  /** A credit card: Investable Net Worth subtracts what's owed on it. */
  isCard: boolean;
  source: NetWorthSource;
  /** An ISO time (bank, manual) or a YYYY-MM-DD (statement, brokerage); null = now / unknown. */
  asOf: string | null;
  /** The bank's figure is older than it should be (a connection needing sign-in). */
  stale: boolean;
  /** The Stash account, for `acct:` items. */
  accountId: string | null;
  /** The manual row, for `asset:` / `liability:` items. */
  manualId: string | null;
};

/** What Net Worth needs of an `/api/investments` account. */
export type InvestmentAccountInput = {
  accountId: string;
  name: string;
  institution: string | null;
  value: number | null;
  baseValue: number | null;
  valueAsOf: string | null;
  live: boolean;
  linkedAccountId: string | null;
};

export type ManualItemInput = {
  id: string;
  name: string;
  value: number;
  category: string;
  updatedAt?: string | null;
};

const cents = (n: number) => Math.round(n * 100) / 100 || 0;

/**
 * Which bucket a Stash account belongs in. Its `kind` first; then what its
 * bank says the account is (a "credit" or "loan" Plaid account is owed money
 * whatever kind it was given); an account fed by a brokerage is Investments.
 */
export function accountBucket(
  kind: AccountKind | string,
  bank: Pick<BankBalance, "type"> | null,
  investmentFeed: boolean,
): { bucket: NetWorthBucket; isCard: boolean } {
  const bankType = bank?.type ?? null;
  if (kind === "credit_card" || bankType === "credit") return { bucket: "liabilities", isCard: true };
  if (bankType === "loan") return { bucket: "liabilities", isCard: false };
  if (kind === "brokerage" || bankType === "investment" || investmentFeed) {
    return { bucket: "investments", isCard: false };
  }
  return { bucket: "cash", isCard: false };
}

/**
 * Every item, Stash accounts first in the user's order (never re-sorted:
 * root CLAUDE.md "Accounts"), then unlinked investment accounts, then manual
 * assets and liabilities as given.
 *
 * `investments` carries live prices on the page and none in the snapshot: a
 * linked account priced live moves by `value − baseValue` on top of its
 * bank balance (only where that balance IS the brokerage's), and an unlinked
 * one is its `value` — the same rule the old page applied.
 */
export function buildNetWorthItems(input: {
  accounts: FinancialAccount[];
  balances: Record<string, number>;
  bankBalances?: Record<string, BankBalance> | null;
  statements?: Record<string, StatementSummary> | null;
  investments?: InvestmentAccountInput[] | null;
  manualAssets?: ManualItemInput[];
  manualLiabilities?: ManualItemInput[];
}): NetWorthItem[] {
  const bankBalances = input.bankBalances ?? {};
  const statements = input.statements ?? {};
  const investments = input.investments ?? [];

  const liveMove: Record<string, number> = {};
  const investmentFed = new Set<string>();
  for (const a of investments) {
    if (!a.linkedAccountId) continue;
    investmentFed.add(a.linkedAccountId);
    if (!a.live || a.value === null || a.baseValue === null) continue;
    if (!bankBalances[a.linkedAccountId]) continue;
    liveMove[a.linkedAccountId] = (liveMove[a.linkedAccountId] ?? 0) + (a.value - a.baseValue);
  }

  const items: NetWorthItem[] = [];
  for (const account of input.accounts) {
    const balance = input.balances[account.id];
    if (balance === undefined || !Number.isFinite(balance)) continue;
    const bank = bankBalances[account.id] ?? null;
    const { bucket, isCard } = accountBucket(account.kind, bank, investmentFed.has(account.id));
    const move = liveMove[account.id];
    const statement = statements[account.id];
    let source: NetWorthSource;
    let asOf: string | null = null;
    if (move !== undefined) {
      source = "live";
    } else if (bank) {
      source = "bank";
      asOf = bank.asOf;
    } else if (statement && statement.rowCount > 0) {
      source = "statement";
      asOf = statement.lastDate || null;
    } else {
      source = "entries";
    }
    items.push({
      key: `acct:${account.id}`,
      bucket,
      name: account.name,
      value: cents(balance + (move ?? 0)),
      isCard,
      source,
      asOf,
      stale: move === undefined && !!bank?.stale,
      accountId: account.id,
      manualId: null,
    });
  }

  for (const a of investments) {
    if (a.linkedAccountId || a.value === null || !Number.isFinite(a.value)) continue;
    items.push({
      key: `plaid:${a.accountId}`,
      bucket: "investments",
      name: a.name,
      value: cents(a.value),
      isCard: false,
      source: a.live ? "live" : "brokerage",
      asOf: a.live ? null : a.valueAsOf,
      stale: false,
      accountId: null,
      manualId: null,
    });
  }

  for (const m of input.manualAssets ?? []) {
    const value = Number(m.value);
    if (!Number.isFinite(value)) continue;
    items.push({
      key: `asset:${m.id}`,
      bucket: "physical",
      name: m.name,
      value: cents(value),
      isCard: false,
      source: "manual",
      asOf: m.updatedAt ?? null,
      stale: false,
      accountId: null,
      manualId: m.id,
    });
  }

  for (const m of input.manualLiabilities ?? []) {
    const value = Number(m.value);
    if (!Number.isFinite(value)) continue;
    items.push({
      key: `liability:${m.id}`,
      bucket: "liabilities",
      name: m.name,
      // Stored as what's owed (positive); its contribution is negative.
      value: cents(-value),
      isCard: m.category.trim().toLowerCase() === "credit card",
      source: "manual",
      asOf: m.updatedAt ?? null,
      stale: false,
      accountId: null,
      manualId: m.id,
    });
  }

  return items;
}

export type NetWorthTotals = {
  netWorth: number;
  cash: number;
  investments: number;
  physical: number;
  /** What's owed, as a positive number. */
  liabilities: number;
  /** Cash & Bank + Investments + Physical Assets. */
  assets: number;
  /** Cash & Bank + Investments − what's owed on credit cards. */
  investable: number;
};

export function summarizeNetWorth(items: Array<Pick<NetWorthItem, "bucket" | "value" | "isCard">>): NetWorthTotals {
  const sums: Record<NetWorthBucket, number> = { cash: 0, investments: 0, physical: 0, liabilities: 0 };
  let cards = 0;
  for (const item of items) {
    if (!Number.isFinite(item.value)) continue;
    sums[item.bucket] += item.value;
    if (item.isCard) cards += item.value;
  }
  const assets = sums.cash + sums.investments + sums.physical;
  return {
    netWorth: cents(assets + sums.liabilities),
    cash: cents(sums.cash),
    investments: cents(sums.investments),
    physical: cents(sums.physical),
    liabilities: cents(-sums.liabilities),
    assets: cents(assets),
    investable: cents(sums.cash + sums.investments + cards),
  };
}
