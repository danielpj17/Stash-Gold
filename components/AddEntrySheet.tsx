"use client";

import { useEffect } from "react";
import { ArrowLeftRight, Receipt, X } from "lucide-react";
import ExpenseForm from "@/components/ExpenseForm";
import TransferModal from "@/components/TransferModal";
import { useRefresh } from "@/contexts/RefreshContext";
import { backdropDismissProps, modalDragHandleProps } from "@/lib/modalBehavior";

export type AddStage = "choose" | "expense" | "transfer";

/**
 * What ＋ opens, in the sidebar and in the installed app's bottom bar: a
 * choice of Expense or Transfer, then that form over the current page. On a
 * phone the choice rises from the bottom, beside the thumb that tapped ＋.
 *
 * The expense form is the same `ExpenseForm` as /new-expense; the transfer is
 * the same `TransferModal` New Expense used to open. Both forms sit in the
 * middle of the screen (`my-auto`, clear of the iPhone's status bar), and a
 * form taller than the screen scrolls rather than losing its top.
 */
export default function AddEntrySheet({ stage, onClose, onStage, onTransferSaved }: {
  stage: AddStage;
  onClose: () => void;
  onStage: (stage: AddStage) => void;
  /** The sheet closes on save, so the confirmation is the parent's to show. */
  onTransferSaved: () => void;
}) {
  const { triggerRefresh } = useRefresh();

  useEffect(() => {
    if (stage === "transfer") return; // TransferModal handles its own Escape
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stage, onClose]);

  if (stage === "transfer") {
    return (
      <TransferModal
        onClose={onClose}
        onSaved={() => {
          onClose();
          triggerRefresh();
          onTransferSaved();
        }}
      />
    );
  }

  if (stage === "expense") {
    return (
      <div
        {...backdropDismissProps(onClose)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="expense-modal-title"
        className="fixed inset-0 z-50 bg-black/60 p-4 flex justify-center overflow-y-auto"
        style={{ paddingTop: "max(1rem, env(safe-area-inset-top))", paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
      >
        <div className="w-full max-w-md my-auto rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
          <div
            {...modalDragHandleProps()}
            className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-2"
          >
            <h3 id="expense-modal-title" className="text-white font-semibold">
              New expense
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
          <div className="p-4">
            <ExpenseForm
              secondary={
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg text-gray-400 hover:text-white transition-colors"
                >
                  Close
                </button>
              }
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
        {...backdropDismissProps(onClose)}
        role="dialog"
        aria-modal="true"
        aria-label="Add"
        className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4"
      >
        <div
          className="w-full sm:max-w-sm rounded-t-2xl sm:rounded-xl bg-[#252525] border border-charcoal-dark p-4 space-y-3"
          style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom, 0px))" }}
        >
          <div className="flex items-center justify-between">
            <h3 className="text-white font-semibold">Add</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-[#2f2f2f]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <ChoiceButton
              icon={<Receipt className="w-6 h-6" />}
              label="Expense"
              hint="Cash, a tip, anything the bank won't send"
              onClick={() => onStage("expense")}
            />
            <ChoiceButton
              icon={<ArrowLeftRight className="w-6 h-6" />}
              label="Transfer"
              hint="Move money between accounts"
              onClick={() => onStage("transfer")}
            />
          </div>
        </div>
      </div>
  );
}

function ChoiceButton({ icon, label, hint, onClick }: {
  icon: React.ReactNode;
  label: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-col items-start gap-2 rounded-xl border border-charcoal-dark bg-[#2c2c2c] p-4 text-left hover:border-[#50C878]/60 hover:bg-[#303030] transition-colors"
    >
      <span className="text-[#50C878]">{icon}</span>
      <span className="text-white font-medium">{label}</span>
      <span className="text-xs text-gray-400">{hint}</span>
    </button>
  );
}

/** A short confirmation that outlives the sheet it came from. */
export function Toast({ text, onDone }: { text: string; onDone: () => void }) {
  useEffect(() => {
    const t = window.setTimeout(onDone, 2500);
    return () => window.clearTimeout(t);
  }, [onDone]);
  return (
    <div
      role="status"
      className="fixed left-1/2 -translate-x-1/2 bottom-24 lg:bottom-6 z-[60] rounded-full border border-[#50C878]/40 bg-[#1f2a22] px-4 py-2 text-sm text-gray-100 shadow-lg"
    >
      {text}
    </div>
  );
}
