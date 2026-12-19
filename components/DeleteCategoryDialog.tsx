"use client";

import { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import GlassDropdown from "@/components/GlassDropdown";
import ToggleRow from "@/components/ToggleRow";
import { MAX_CATEGORY_NAME, type BudgetCategory } from "@/lib/categories";
import { categoryInUse, usageLines, type CategoryUsage } from "@/lib/categoryUsage";
import { backdropDismissProps, modalDragHandleProps } from "@/lib/modalBehavior";

/** Not a possible category name: normalizing trims names. */
const NEW = " new ";

export type DeleteCategoryBody = { moveTo?: string; newCategory?: { name: string }; addBudget: boolean };

/**
 * Deleting a category: what is tied to it, and where that goes. Anything in
 * use must move to another category (or a new one) first; archiving instead is
 * offered beside it. The move can be undone for an hour.
 */
export default function DeleteCategoryDialog({
  category,
  others,
  onClose,
  onArchive,
  onDelete,
}: {
  category: BudgetCategory;
  /** The active categories everything can move to. */
  others: BudgetCategory[];
  onClose: () => void;
  onArchive?: () => void;
  /** Throws with the message to show when it fails. */
  onDelete: (body: DeleteCategoryBody) => Promise<void>;
}) {
  const [usage, setUsage] = useState<CategoryUsage | null>(null);
  const [error, setError] = useState("");
  const [target, setTarget] = useState("");
  const [newName, setNewName] = useState("");
  const [addBudget, setAddBudget] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/categories/${category.id}`, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? `Failed to load (${res.status})`);
        if (!cancelled) setUsage(data as CategoryUsage);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [category.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const inUse = usage !== null && categoryInUse(usage);
  const hasBudget = usage !== null && usage.budget.months > 0;
  const lines = usage ? usageLines(usage) : [];
  const targetName = target === NEW ? newName.trim() : target;
  const ready = usage !== null && !busy && (inUse ? targetName !== "" : true);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const moving = inUse && targetName !== "";
      await onDelete({
        ...(moving ? (target === NEW ? { newCategory: { name: targetName } } : { moveTo: target }) : {}),
        addBudget: moving && hasBudget && addBudget,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete");
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60"
      {...backdropDismissProps(() => !busy && onClose())}
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-category-title"
    >
      <div
        className="rounded-xl bg-[#252525] border border-charcoal-dark flex flex-col w-full max-w-md max-h-[85vh] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          {...modalDragHandleProps()}
          className="px-4 py-3 rounded-t-xl bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3"
        >
          <h2 id="delete-category-title" className="text-white font-semibold truncate">
            Delete {category.name}?
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close"
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto text-sm text-gray-300">
          {usage === null && !error && (
            <p className="flex items-center gap-2 text-gray-400">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Checking what uses it…
            </p>
          )}

          {usage && lines.length === 0 && <p>Nothing uses it, so nothing else changes.</p>}

          {lines.length > 0 && (
            <div>
              <p className="text-gray-400">{inUse ? "Tied to it:" : "Only its budget goes with it:"}</p>
              <ul className="mt-1 list-disc pl-5 space-y-0.5 text-white">
                {lines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          )}

          {inUse && (
            <div className="space-y-2">
              <span className="block text-gray-400">Move everything to</span>
              <GlassDropdown
                aria-label="Move everything to"
                value={target}
                onChange={setTarget}
                options={[...others.map((c) => ({ value: c.name, label: c.name })), { value: NEW, label: "+ New category…" }]}
                placeholder="Choose a category…"
                size="md"
                className="w-full"
              />
              {target === NEW && (
                <input
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  maxLength={MAX_CATEGORY_NAME}
                  placeholder="New category name"
                  aria-label="New category name"
                  className="w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-[#50C878]"
                />
              )}
              {hasBudget && (
                <div className="-mx-3">
                  <ToggleRow
                    checked={addBudget}
                    onChange={setAddBudget}
                    label={`Add its budget to ${targetName || "that category"}`}
                    description="Every month, so your total budget stays the same. Off drops it."
                  />
                </div>
              )}
            </div>
          )}

          {inUse && onArchive && (
            <p className="text-xs text-gray-400">
              Want to keep the history as it is?{" "}
              <button type="button" onClick={onArchive} disabled={busy} className="text-[#50C878] hover:underline">
                Archive it instead
              </button>
              : it leaves every list, and past months still show it.
            </p>
          )}

          {error && (
            <p role="alert" className="text-red-400">
              {error}
            </p>
          )}
        </div>

        <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-md px-4 py-2 text-sm text-gray-300 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!ready}
            className="inline-flex items-center gap-2 rounded-md bg-red-500/90 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden />}
            {inUse ? "Move and delete" : "Delete"}
          </button>
        </div>
      </div>
    </div>
  );
}
