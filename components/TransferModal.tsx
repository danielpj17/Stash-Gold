"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, Save, X } from "lucide-react";
import GlassDropdown from "@/components/GlassDropdown";
import { useAccounts } from "@/contexts/AccountsContext";
import { backdropDismissProps, modalDragHandleProps } from "@/lib/modalBehavior";
import {
  EXTERNAL_TRANSFER_DESTINATIONS,
  EXTERNAL_TRANSFER_SOURCES,
} from "@/services/accountBalancesService";
import { submitTransfer } from "@/services/transactionsApi";

/**
 * Log a transfer between accounts — ＋ → Transfer (`AddEntrySheet`). The same
 * fields and the same `submitTransfer` as the Budget page's Transfers card:
 * your accounts (in your order, never re-sorted) plus the external labels.
 */
export default function TransferModal({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { activeAccounts } = useAccounts();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "error">("idle");
  const [error, setError] = useState("");

  const fromOptions = useMemo(
    () => [
      ...activeAccounts.map((a) => ({ value: a.id, label: a.name })),
      ...EXTERNAL_TRANSFER_SOURCES.map((label) => ({ value: label, label })),
    ],
    [activeAccounts],
  );
  const toOptions = useMemo(
    () => [
      ...activeAccounts.map((a) => ({ value: a.id, label: a.name })),
      ...EXTERNAL_TRANSFER_DESTINATIONS.map((label) => ({ value: label, label })),
    ],
    [activeAccounts],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const num = parseFloat(amount.replace(/,/g, ""));
    if (!from || !to || Number.isNaN(num) || num <= 0) {
      setStatus("error");
      setError("Choose from and to accounts and enter a valid amount.");
      return;
    }
    if (from === to) {
      setStatus("error");
      setError("From and To are the same account.");
      return;
    }
    setStatus("submitting");
    setError("");
    try {
      await submitTransfer({ transferFrom: from, transferTo: to, amount: num });
      onSaved();
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "Failed to save the transfer.");
    }
  };

  return (
    <div
      {...backdropDismissProps(onClose)}
      role="dialog"
      aria-modal="true"
      aria-labelledby="transfer-modal-title"
      className="fixed inset-0 z-50 bg-black/60 p-4 flex justify-center overflow-y-auto"
      style={{ paddingTop: "max(1rem, env(safe-area-inset-top))", paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
    >
      <div className="w-full max-w-md my-auto rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
        <div
          {...modalDragHandleProps()}
          className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-2"
        >
          <h3 id="transfer-modal-title" className="text-white font-semibold">
            New transfer
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-[#2f2f2f]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <form onSubmit={save} className="p-4 space-y-3">
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-1">From</label>
            <GlassDropdown
              value={from}
              onChange={setFrom}
              options={fromOptions}
              placeholder="From…"
              className="w-full"
              size="md"
              aria-label="Transfer from"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-1">To</label>
            <GlassDropdown
              value={to}
              onChange={setTo}
              options={toOptions}
              placeholder="To…"
              className="w-full"
              size="md"
              aria-label="Transfer to"
            />
          </div>
          <div>
            <label htmlFor="transfer-amount" className="block text-sm font-medium text-gray-300 mb-1">
              Amount
            </label>
            <input
              id="transfer-amount"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 focus:border-accent focus:ring-1 focus:ring-accent outline-none tabular-nums"
            />
          </div>
          {status === "error" && <p className="text-sm text-red-400">{error}</p>}
          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={status === "submitting"}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-accent text-white font-medium hover:bg-accent-dark disabled:opacity-50 transition-colors"
            >
              {status === "submitting" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-gray-400 hover:text-white transition-colors"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
