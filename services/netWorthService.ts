import type { SheetRow, TransferRow } from "@/services/transactionsApi";
import { expandSplits } from "@/lib/splits";

/** A month's money in and out, for Net Worth's Monthly Cash Flow tile. */
export type CashFlowSummary = {
  earning: number;
  spending: number;
  investing: number;
  saving: number;
};

function asFiniteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isInvestingLabel(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!v) return false;
  return [
    "invest",
    "brokerage",
    "roth",
    "ira",
    "401k",
    "hsa",
    "crypto",
    "stocks",
    "fidelity",
    "robinhood",
    "schwab",
  ].some((keyword) => v.includes(keyword));
}

/**
 * Income, spending, investing and what's left, over the rows given (the
 * page passes the selected month's, from the cached full-year data).
 *
 * `saving` is income minus spending AND investing — so money moved into an
 * investment account lowers the savings rate. Kept as it always was.
 */
export function summarizeCashFlow(rows: SheetRow[], transfers: TransferRow[]): CashFlowSummary {
  // A purchase split across categories counts each piece in its own (lib/splits.ts):
  // an Investments piece is investing, not spending.
  const expenses = expandSplits(rows);
  const earning = expenses
    .filter((row) => row.expenseType.trim().toLowerCase() === "income")
    .reduce((sum, row) => sum + asFiniteNumber(row.amount), 0);

  const spending = expenses
    .filter((row) => {
      const type = row.expenseType.trim().toLowerCase();
      return type !== "income" && type !== "investments" && type !== "tithing";
    })
    .reduce((sum, row) => sum + asFiniteNumber(row.amount), 0);

  const investingFromExpenses = expenses
    .filter((row) => row.expenseType.trim().toLowerCase() === "investments")
    .reduce((sum, row) => sum + asFiniteNumber(row.amount), 0);

  // Include transfers into investing accounts (and subtract transfers out).
  const investingFromTransfers = transfers.reduce((sum, row) => {
    const fromInvesting = isInvestingLabel(row.transferFrom);
    const toInvesting = isInvestingLabel(row.transferTo || row.description || "");
    const amount = asFiniteNumber(row.amount);
    if (toInvesting && !fromInvesting) return sum + amount;
    if (fromInvesting && !toInvesting) return sum - amount;
    return sum;
  }, 0);

  const investing = investingFromExpenses + investingFromTransfers;
  return { earning, spending, investing, saving: earning - (spending + investing) };
}
