"use client";

import { useState } from "react";
import GlassDropdown from "@/components/GlassDropdown";
import NumberField from "@/components/NumberField";
import { useRefresh } from "@/contexts/RefreshContext";
import {
  keepBothTransactions,
  submitExpense,
  type ExpensePayload,
  type MatchedEmail,
} from "@/services/transactionsApi";
import { useCategories } from "@/contexts/CategoriesContext";
import { fmtDollars } from "@/lib/emailSyncLabels";
import { Loader2 } from "lucide-react";

/**
 * Log an expense by hand: the ＋ sheet's Expense, and the /new-expense page
 * (kept for old links and bookmarks). One form, so the two can't drift.
 *
 * No account picker: the server routes an accountless expense to the user's
 * default account (`insertTransaction` → `getDefaultAccountId`), which is the
 * same place a Shortcut-logged expense lands. Change the default under
 * Reconcile → Accounts.
 *
 * `secondary` is the button beside Save (Close in the sheet, View Budget on
 * the page).
 */
export default function ExpenseForm({ secondary }: { secondary?: React.ReactNode }) {
  const { triggerRefresh } = useRefresh();
  const { typeOptions } = useCategories();
  const [expenseType, setExpenseType] = useState("");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "success" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");
  /**
   * Set when the entry answered a card alert instead of adding a row (email
   * sync, plan §5.7). Holds what was posted so "Keep both" can re-post it.
   */
  const [matched, setMatched] = useState<{ email: MatchedEmail; payload: ExpensePayload } | null>(null);
  const [possibleDuplicate, setPossibleDuplicate] = useState(false);
  const [keepingBoth, setKeepingBoth] = useState(false);

  const handleKeepBoth = async () => {
    if (!matched) return;
    setKeepingBoth(true);
    try {
      await keepBothTransactions(matched.email, matched.payload);
      triggerRefresh();
      setMatched(null);
    } catch (err) {
      setStatus("error");
      setErrorMessage(err instanceof Error ? err.message : "Failed to keep both.");
    } finally {
      setKeepingBoth(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const num = parseFloat(amount);
    if (!expenseType || Number.isNaN(num) || num <= 0) {
      setStatus("error");
      setErrorMessage("Please select a type and enter a valid amount.");
      return;
    }
    setStatus("submitting");
    setErrorMessage("");
    setMatched(null);
    setPossibleDuplicate(false);
    try {
      const payload: ExpensePayload = {
        expenseType,
        amount: num,
        description: description.trim(),
      };
      const saved = await submitExpense(payload);
      if (saved.matchedEmail) setMatched({ email: saved.matchedEmail, payload });
      setPossibleDuplicate(Boolean(saved.possibleDuplicateOf));
      triggerRefresh();
      setStatus("success");
      setAmount("");
      setDescription("");
      setExpenseType("");
    } catch (err) {
      setStatus("error");
      setErrorMessage(err instanceof Error ? err.message : "Failed to submit.");
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor="expenseType" className="block text-sm font-medium text-gray-300 mb-1">
          Expense Type
        </label>
        <GlassDropdown
          id="expenseType"
          value={expenseType}
          onChange={setExpenseType}
          options={typeOptions.map((opt) => ({ value: opt, label: opt }))}
          placeholder="Select type"
          className="w-full"
          size="md"
          aria-label="Expense type"
        />
      </div>

      <div>
        <label htmlFor="amount" className="block text-sm font-medium text-gray-300 mb-1">
          Amount
        </label>
        <NumberField
          id="amount"
          value={amount}
          onChange={setAmount}
          step={0.01}
          min={0}
          required
          prefix="$"
          placeholder="0.00"
          size="lg"
          aria-label="Amount"
        />
      </div>

      <div>
        <label htmlFor="description" className="block text-sm font-medium text-gray-300 mb-1">
          Description
        </label>
        <input
          id="description"
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Optional notes"
          className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 focus:border-accent focus:ring-1 focus:ring-accent outline-none"
        />
      </div>

      {status === "error" && <p className="text-sm text-red-400">{errorMessage}</p>}
      {status === "success" && !matched && (
        <p className="text-sm text-accent">
          Saved. Dashboard will reflect the new transaction.
          {possibleDuplicate && (
            <span className="block text-xs text-yellow-200/90 mt-1">
              A card alert for the same amount was already filed — both are listed under Possible duplicates in
              Categorize.
            </span>
          )}
        </p>
      )}
      {status === "success" && matched && (
        <div className="text-sm rounded-lg border border-[#50C878]/40 bg-[#50C878]/10 px-3 py-2 text-gray-100">
          Matched your card alert
          {matched.email.merchantName ? ` (${matched.email.merchantName})` : ""} — filed it
          {typeof matched.email.previousAmount === "number" &&
          Math.round(matched.email.previousAmount * 100) !== Math.round(matched.payload.amount * 100)
            ? ` at ${fmtDollars(matched.payload.amount)} (the alert said ${fmtDollars(matched.email.previousAmount)})`
            : ""}
          , no second entry.{" "}
          <button
            type="button"
            disabled={keepingBoth}
            onClick={() => void handleKeepBoth()}
            className="underline text-[#50C878] hover:brightness-110 disabled:opacity-50"
          >
            {keepingBoth ? "Keeping both…" : "Keep both instead?"}
          </button>
        </div>
      )}

      <div className="flex gap-3 pt-2">
        <button
          type="submit"
          disabled={status === "submitting"}
          className="px-4 py-2 rounded-lg bg-accent text-white font-medium hover:bg-accent-dark disabled:opacity-50 flex items-center gap-2"
        >
          {status === "submitting" ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Saving…
            </>
          ) : (
            "Save"
          )}
        </button>
        {secondary}
      </div>
    </form>
  );
}
