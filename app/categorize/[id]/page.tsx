"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, Check, Loader2, Pencil, Plus, Scissors, Split, Trash2, X } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import ToggleRow from "@/components/ToggleRow";
import { useAccounts } from "@/contexts/AccountsContext";
import { useRefresh } from "@/contexts/RefreshContext";
import { EXPENSE_CATEGORIES, EXPENSE_TYPE_OPTIONS, CATEGORY_COLORS } from "@/lib/constants";
import { EMAIL_SYNC_CONFIG } from "@/lib/email/config";
import { amountChangeLabel, fmtCents, fmtDollars } from "@/lib/emailSyncLabels";
import { stashConfirm } from "@/components/StashDialog";
import { MAX_SPLIT_LINES, type CategorySplit } from "@/lib/splits";

type Item = {
  id: string;
  kind: "expense" | "income" | "transfer";
  amount: number;
  originalAmount: number | null;
  date: string;
  description: string;
  account: string | null;
  transferFrom: string | null;
  transferTo: string | null;
  category: string | null;
  categorizedBy: string | null;
  reviewStatus: "needs_review" | "confirmed";
  isPending: boolean;
  autoMerged: boolean;
  /** Pieces filed under other categories; `category` keeps the rest (lib/splits.ts). */
  splits: CategorySplit[];
  merchant: { id: string; displayName: string; mode: string; shortlist: string[]; defaultCategory: string | null } | null;
};
type Detail = {
  item: Item;
  fromEmail: boolean;
  /** A Venmo payment to a person — never offered a guess (lib/email/rules.ts). */
  person?: boolean;
  /** A Venmo leg (bank/card ↔ Venmo) whose unknown side is a Venmo account. */
  venmoLeg?: boolean;
  /** Venmo accounts — by Venmo email or a Venmo bank connection (decide.ts isVenmoAccount). */
  venmoAccountIds?: string[];
  reviewedByName: string | null;
  /** Matched to a statement line in Reconcile: its amount is the statement's. */
  claimed?: boolean;
  amountHistory: Array<{ oldAmount: number; newAmount: number; reason: string; changedAt: string }>;
};

/** Where a card alert's amount usually isn't the final one: a tip, a gas fill-up. */
const FINAL_AMOUNT_CATEGORIES: readonly string[] = [...EMAIL_SYNC_CONFIG.tipCategories, EMAIL_SYNC_CONFIG.gasCategory];

/** "$12.50", "12.50", "12" -> cents; anything else (or zero) -> null. */
function parseMoneyCents(raw: string): number | null {
  const s = raw.replace(/[$,\s]/g, "");
  if (!/^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents > 0 ? cents : null;
}

/** A split line as typed: the amount stays text until it's saved. */
type SplitLine = { key: number; category: string; amount: string };
let nextSplitKey = 1;
const toSplitLines = (splits: CategorySplit[]): SplitLine[] =>
  splits.map((s) => ({ key: nextSplitKey++, category: s.category, amount: s.amount.toFixed(2) }));

/**
 * The categorize screen (plan §5.10): big buttons for the shortlist or the
 * guess, Other for the full grid, and the two rule toggles. Push
 * notifications deep-link here.
 */
export default function CategorizeItemPage() {
  const params = useParams<{ id: string }>();
  const id = decodeURIComponent(String(params?.id ?? ""));
  const router = useRouter();
  const { activeAccounts, labelFor } = useAccounts();
  const { triggerRefresh } = useRefresh();

  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [always, setAlways] = useState(false);
  const [addToShortlist, setAddToShortlist] = useState(false);
  // The shortlist as set here, sent whole with the pick (which is always added).
  const [shortlistPicks, setShortlistPicks] = useState<string[]>([]);
  const [alreadyFiled, setAlreadyFiled] = useState<{ category: string | null; by: string | null; you: boolean } | null>(
    null,
  );
  const [changing, setChanging] = useState(false);
  // Editable before you pick; saved together with the pick (or on its own via
  // "Save description" when there's nothing left to pick).
  const [description, setDescription] = useState("");
  const [descriptionSaved, setDescriptionSaved] = useState(false);
  // The final amount: a card alert comes at the swipe, before the tip (or the
  // real fill-up after a gas hold). Saved with the pick, like the description.
  const [finalAmount, setFinalAmount] = useState("");
  const [finalOpen, setFinalOpen] = useState(false);
  // Renaming the merchant here (the same edit as Rules → name).
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [amountSaved, setAmountSaved] = useState(false);
  // Split across categories: the lines carve pieces out for other categories
  // and the category picked below keeps the rest. Saved with the pick, or on
  // its own ("Save split") once the row is filed.
  const [splitLines, setSplitLines] = useState<SplitLine[]>([]);
  const [splitSaved, setSplitSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/categorize/${encodeURIComponent(id)}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? `Failed to load (${res.status})`);
      setDetail(data as Detail);
      setDescription((data as Detail).item.description ?? "");
      setSplitLines(toSplitLines((data as Detail).item.splits ?? []));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const item = detail?.item ?? null;
  const merchant = item?.merchant ?? null;
  const primaryChoices = useMemo(() => {
    if (!item) return [];
    if (merchant?.mode === "ask_shortlist" && merchant.shortlist.length > 0) return merchant.shortlist;
    const guess = item.category ?? (detail?.person ? null : merchant?.defaultCategory ?? null);
    return guess ? [guess] : [];
  }, [item, merchant, detail?.person]);
  /**
   * The merchant already has a rule (as `decideCategory` reads it: a shortlist
   * with nothing on it still asks from everything), so the rule card stays
   * hidden. Changing the rule is the Rules page's job.
   */
  const merchantSetUp =
    merchant !== null &&
    (merchant.mode === "auto" ||
      merchant.mode === "skip" ||
      (merchant.mode === "ask_shortlist" && merchant.shortlist.length > 0));

  const descriptionChanged = item !== null && description.trim() !== (item.description ?? "").trim();
  /** Sent with any save, only when edited — an untouched field never rewrites the row. */
  const descriptionPatch = useMemo(
    () => (descriptionChanged ? { description: description.trim() } : {}),
    [descriptionChanged, description],
  );
  /** A pending card-alert purchase, not yet matched to a statement: its amount may still change. */
  const canSetFinal =
    item !== null && detail?.fromEmail === true && detail.claimed !== true && item.kind === "expense" && item.isPending;
  const finalCents = parseMoneyCents(finalAmount);
  const finalInvalid = canSetFinal && finalAmount.trim() !== "" && finalCents === null;
  const finalChanged =
    canSetFinal && item !== null && finalCents !== null && finalCents !== Math.round(item.amount * 100);
  /** Sent with any save, only when it differs from the alert's amount. */
  const amountPatch = useMemo(
    () => (finalChanged && finalCents !== null ? { amount: finalCents / 100 } : {}),
    [finalChanged, finalCents],
  );
  /** A restaurant or gas guess: open the field without a tap. */
  const expectFinal =
    item !== null && FINAL_AMOUNT_CATEGORIES.includes(item.category ?? merchant?.defaultCategory ?? "");
  const showFinal = canSetFinal && (finalOpen || expectFinal || finalAmount !== "");

  /** Only a purchase splits; an income or a transfer counts whole. */
  const canSplit = item !== null && item.kind === "expense";
  /** The total the split divides: the final amount being typed, else the row's. */
  const splitTotalCents = item ? (finalChanged && finalCents !== null ? finalCents : Math.round(item.amount * 100)) : 0;
  const splitLineCents = splitLines.map((l) => parseMoneyCents(l.amount));
  const splitLinesCents = splitLineCents.reduce<number>((s, c) => s + (c ?? 0), 0);
  const splitRestCents = splitTotalCents - splitLinesCents;
  /** Why the lines on screen can't be saved, or null when they can. */
  const splitProblem =
    splitLines.length === 0
      ? null
      : splitLines.some((l) => !l.category)
        ? "Pick a category for each line."
        : splitLineCents.some((c) => c === null)
          ? "Enter an amount like 12.50 for each line."
          : splitRestCents <= 0
            ? `The split adds up to ${fmtCents(splitLinesCents)}, more than the ${fmtCents(splitTotalCents)} purchase.`
            : null;
  const splitChanged =
    item !== null &&
    JSON.stringify(splitLines.map((l, i) => [l.category, splitLineCents[i]])) !==
      JSON.stringify((item.splits ?? []).map((s) => [s.category, Math.round(s.amount * 100)]));
  /** Sent with any save, only when edited — an untouched split never rewrites the row. */
  const splitsPatch = useMemo(
    () =>
      canSplit && splitChanged && splitProblem === null
        ? { splits: splitLines.map((l, i) => ({ category: l.category, amount: (splitLineCents[i] ?? 0) / 100 })) }
        : {},
    [canSplit, splitChanged, splitProblem, splitLines, splitLineCents],
  );
  /** Stops a pick that would drop the split on the floor; null when it's fine. */
  const splitBlocksPick = (category: string): string | null => {
    if (!canSplit || splitLines.length === 0) return null;
    if (splitProblem) return splitProblem;
    if (category === "Income") return "An income can't be split. Remove the split lines first.";
    return null;
  };

  /**
   * Rename the merchant: every alert under it shows the new name from now on.
   * When the description still reads as the old name (an alert's raw text),
   * it follows, unsaved — it goes with the pick, like any description edit.
   */
  const saveName = useCallback(async () => {
    if (!merchant) return;
    const next = nameDraft.trim();
    if (!next || next === merchant.displayName) {
      setRenaming(false);
      return;
    }
    setNameBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/merchants/${encodeURIComponent(merchant.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? "Failed to rename");
      const old = merchant.displayName;
      setDetail((d) =>
        d?.item.merchant ? { ...d, item: { ...d.item, merchant: { ...d.item.merchant, displayName: next.slice(0, 80) } } } : d,
      );
      setDescription((cur) => (cur.trim() === old.trim() ? next.slice(0, 80) : cur));
      setRenaming(false);
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to rename");
    } finally {
      setNameBusy(false);
    }
  }, [merchant, nameDraft, triggerRefresh]);

  /** Is a pick (category or account) on screen that will carry the description? */
  const pickPending = item
    ? item.kind === "transfer"
      ? item.reviewStatus === "needs_review"
      : alreadyFiled !== null || changing || item.reviewStatus === "needs_review"
    : false;

  const answer = useCallback(
    async (category: string) => {
      if (finalInvalid) {
        setError("Enter the final amount like 12.50, or clear it.");
        return;
      }
      const blocked = splitBlocksPick(category);
      if (blocked) {
        setError(blocked);
        return;
      }
      setBusy(true);
      setError("");
      try {
        const res = await fetch(`/api/categorize/${encodeURIComponent(id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category,
            always,
            addToShortlist,
            ...(addToShortlist ? { shortlist: shortlistPicks } : {}),
            ...descriptionPatch,
            ...amountPatch,
            ...splitsPatch,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          setAlreadyFiled({ category: data.category ?? null, by: data.reviewedByName ?? null, you: data.reviewedByYou === true });
          return;
        }
        if (!res.ok) throw new Error(data?.error ?? "Failed to save");
        triggerRefresh();
        router.push("/categorize");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save");
      } finally {
        setBusy(false);
      }
    },
    // splitBlocksPick reads splitProblem and splitLines.
    [id, always, addToShortlist, shortlistPicks, descriptionPatch, amountPatch, splitsPatch, splitProblem, splitLines, finalInvalid, router, triggerRefresh],
  );

  /**
   * "Don't categorize": keep it out of the budget, keep the balance moving —
   * it becomes a transfer to (or from) "Other". Stays on this screen with an
   * Undo, since the item leaves To categorize.
   */
  const [keptOut, setKeptOut] = useState(false);
  const dontCategorize = useCallback(
    async (undo: boolean) => {
      setBusy(true);
      setError("");
      try {
        const res = await fetch(`/api/categorize/${encodeURIComponent(id)}/dont-categorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(undo ? { undo: true } : {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? "Failed to save");
        triggerRefresh();
        setKeptOut(!undo);
        // Reload either way: it's now a transfer (no category to pick) or a question again.
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save");
      } finally {
        setBusy(false);
      }
    },
    [id, triggerRefresh, load],
  );

  /** "Change" after Already filed: the ordinary edit route. */
  const change = useCallback(
    async (category: string) => {
      if (finalInvalid) {
        setError("Enter the final amount like 12.50, or clear it.");
        return;
      }
      const blocked = splitBlocksPick(category);
      if (blocked) {
        setError(blocked);
        return;
      }
      setBusy(true);
      try {
        const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expenseType: category,
            ...descriptionPatch,
            ...("amount" in amountPatch ? { ...amountPatch, amountReason: "manual" } : {}),
            ...splitsPatch,
          }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data?.error ?? "Failed to change");
        }
        triggerRefresh();
        router.push("/categorize");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to change");
      } finally {
        setBusy(false);
      }
    },
    // splitBlocksPick reads splitProblem and splitLines.
    [id, descriptionPatch, amountPatch, splitsPatch, splitProblem, splitLines, finalInvalid, router, triggerRefresh],
  );

  /** The split on its own, for a row that's already filed (nothing left to pick). */
  const saveSplit = useCallback(async () => {
    if (!("splits" in splitsPatch)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(splitsPatch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? "Failed to save the split");
      const saved = Array.isArray(data?.splits) ? (data.splits as CategorySplit[]) : [];
      setDetail((d) => (d ? { ...d, item: { ...d.item, splits: saved.map((x) => ({ category: x.category, amount: Number(x.amount) })) } } : d));
      setSplitLines(toSplitLines(saved.map((x) => ({ category: x.category, amount: Number(x.amount) }))));
      setSplitSaved(true);
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the split");
    } finally {
      setBusy(false);
    }
  }, [id, splitsPatch, triggerRefresh]);

  /** Final amount only, for a row that's already filed (nothing left to pick). */
  const saveAmount = useCallback(async () => {
    if (finalCents === null) return;
    const newAmount = finalCents / 100;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: newAmount, amountReason: "manual" }),
      });
      if (!res.ok) throw new Error("Failed to save the amount");
      setDetail((d) =>
        d
          ? {
              ...d,
              item: { ...d.item, amount: newAmount, originalAmount: d.item.originalAmount ?? d.item.amount },
              amountHistory: [
                ...d.amountHistory,
                { oldAmount: d.item.amount, newAmount, reason: "manual", changedAt: new Date().toISOString() },
              ],
            }
          : d,
      );
      setFinalAmount("");
      setAmountSaved(true);
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the amount");
    } finally {
      setBusy(false);
    }
  }, [id, finalCents, triggerRefresh]);

  /** Description only — for a row that's already filed (nothing left to pick). */
  const saveDescription = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: description.trim() }),
      });
      if (!res.ok) throw new Error("Failed to save the description");
      setDetail((d) => (d ? { ...d, item: { ...d.item, description: description.trim() } } : d));
      setDescriptionSaved(true);
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the description");
    } finally {
      setBusy(false);
    }
  }, [id, description, triggerRefresh]);

  const setTransferSide = useCallback(
    async (accountId: string) => {
      if (!item) return;
      setBusy(true);
      try {
        const body = item.transferTo === null ? { transferTo: accountId } : { transferFrom: accountId };
        const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, ...descriptionPatch }),
        });
        if (!res.ok) throw new Error("Failed to save");
        triggerRefresh();
        router.push("/categorize");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed");
      } finally {
        setBusy(false);
      }
    },
    [id, item, descriptionPatch, router, triggerRefresh],
  );

  const split = useCallback(async () => {
    if (!await stashConfirm("Split this back into the two separate purchases the alerts described?")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/transactions/${encodeURIComponent(id)}/split`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? "Failed to split");
      triggerRefresh();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to split");
    } finally {
      setBusy(false);
    }
  }, [id, load, triggerRefresh]);

  const bigButton = (category: string) => (
    <button
      key={category}
      type="button"
      disabled={busy}
      onClick={() => void (alreadyFiled || changing ? change(category) : answer(category))}
      className="flex items-center gap-3 rounded-xl border border-charcoal-dark bg-[#2C2C2C] px-4 py-4 text-left text-white text-lg hover:border-[#50C878]/60 hover:bg-[#333] transition disabled:opacity-50"
    >
      <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: CATEGORY_COLORS[category] ?? "#50C878" }} />
      {category}
    </button>
  );

  const grid = (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
      {EXPENSE_TYPE_OPTIONS.map((category) => (
        <button
          key={category}
          type="button"
          disabled={busy}
          onClick={() => void (alreadyFiled || changing ? change(category) : answer(category))}
          className="rounded-lg border border-charcoal-dark bg-[#2C2C2C] px-3 py-2.5 text-sm text-gray-200 text-left hover:border-[#50C878]/60 hover:text-white transition disabled:opacity-50"
        >
          {category}
        </button>
      ))}
    </div>
  );

  const venmoAccounts = activeAccounts.filter(
    (a) => a.alertSource === "venmo" || (detail?.venmoAccountIds ?? []).includes(a.id),
  );
  // A Venmo leg asks "which Venmo?"; a card payment or bank transfer asks
  // which of your other accounts — never the side that is already known.
  const knownSide = item ? (item.transferFrom ?? item.transferTo) : null;
  const sidePicker =
    detail?.venmoLeg && venmoAccounts.length > 0
      ? venmoAccounts
      : activeAccounts.filter((a) => a.id !== knownSide);

  return (
    <DashboardLayout>
      <div className="space-y-5 max-w-lg mx-auto">
        <div className="flex items-center gap-3">
          <Link
            href="/categorize"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white hover:bg-[#2d2d2d] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden />
            Categorize
          </Link>
        </div>

        {error && <p className="text-sm text-red-400">{error}</p>}
        {!detail && !error && (
          <p className="text-sm text-gray-400 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading…
          </p>
        )}

        {item && (
          <>
            <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-5 text-center space-y-1">
              <p className="text-3xl font-semibold text-white tabular-nums">{fmtDollars(item.amount)}</p>
              {item.kind !== "transfer" && merchant && renaming ? (
                <form
                  className="flex items-center justify-center gap-2 pt-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveName();
                  }}
                >
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setRenaming(false);
                    }}
                    maxLength={80}
                    aria-label="Merchant name"
                    className="min-w-0 flex-1 max-w-xs rounded-lg bg-[#1A1A1A] border border-charcoal-dark px-3 py-2 text-base text-white text-center focus:outline-none focus:border-[#50C878]/60"
                  />
                  <button
                    type="submit"
                    disabled={nameBusy}
                    aria-label="Save name"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#50C878] text-[#1A1A1A] hover:brightness-110 transition disabled:opacity-50"
                  >
                    {nameBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-5 h-5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenaming(false)}
                    aria-label="Cancel rename"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#353535] text-gray-300 hover:text-white transition"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </form>
              ) : item.kind !== "transfer" && merchant ? (
                <p className="text-lg text-gray-200 flex items-center justify-center gap-1">
                  <span className="min-w-0 break-words">{merchant.displayName}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setNameDraft(merchant.displayName);
                      setRenaming(true);
                    }}
                    aria-label={`Rename ${merchant.displayName}`}
                    title="Rename"
                    className="shrink-0 -my-2 p-2 rounded-md text-gray-500 hover:text-white transition"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                </p>
              ) : (
                <p className="text-lg text-gray-200">{item.description}</p>
              )}
              <p className="text-sm text-gray-500">
                {item.date}
                {item.kind !== "transfer" && item.account ? ` · ${labelFor(item.account)}` : ""}
                {item.isPending ? " · pending" : ""}
              </p>
              {item.originalAmount !== null && (
                <p className="text-xs text-gray-400">updated from {fmtDollars(item.originalAmount)}</p>
              )}
              {canSetFinal && !showFinal && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setFinalOpen(true)}
                    className="text-sm text-[#50C878] hover:brightness-110"
                  >
                    Add a tip or final amount
                  </button>
                </div>
              )}
              {item.autoMerged && (
                <div className="pt-2">
                  <span className="text-xs text-yellow-200/90 mr-2">auto-merged from two alerts</span>
                  <button
                    type="button"
                    onClick={() => void split()}
                    disabled={busy}
                    className="inline-flex items-center gap-1 text-xs text-gray-300 hover:text-white underline disabled:opacity-50"
                  >
                    <Scissors className="w-3 h-3" /> Split back into two
                  </button>
                </div>
              )}
            </div>

            {showFinal && (
              <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-3 space-y-2">
                <label htmlFor="categorize-final-amount" className="block text-xs text-gray-400">
                  Final amount, with tip
                </label>
                <div className="relative">
                  <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-base text-gray-500">
                    $
                  </span>
                  {/* text-base (16px) so iOS doesn't zoom the page when the field is focused. */}
                  <input
                    id="categorize-final-amount"
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={finalAmount}
                    placeholder={item.amount.toFixed(2)}
                    onChange={(e) => {
                      setFinalAmount(e.target.value);
                      setAmountSaved(false);
                    }}
                    className="w-full pl-7 pr-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-base text-gray-200 tabular-nums placeholder-gray-500 focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                  />
                </div>
                {finalInvalid ? (
                  <p className="text-xs text-red-400">Enter an amount like 12.50.</p>
                ) : finalChanged && finalCents !== null ? (
                  pickPending ? (
                    <p className="text-xs text-gray-500">
                      {fmtDollars(item.amount)} → {fmtCents(finalCents)}. Saved with your pick below.
                    </p>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void saveAmount()}
                      disabled={busy}
                      className="rounded-md bg-[#353535] px-3 py-1.5 text-sm text-gray-200 hover:text-white hover:bg-[#404040] transition disabled:opacity-50"
                    >
                      Save {fmtCents(finalCents)}
                    </button>
                  )
                ) : amountSaved ? (
                  <p className="text-xs text-[#50C878] flex items-center gap-1">
                    <Check className="w-3 h-3" aria-hidden /> Saved
                  </p>
                ) : (
                  <p className="text-xs text-gray-500">
                    The card alert comes at the swipe, before the tip. Leave this empty if {fmtDollars(item.amount)} is
                    the total.
                  </p>
                )}
              </div>
            )}

            <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-3 space-y-2">
              <label htmlFor="categorize-description" className="block text-xs text-gray-400">
                Description
              </label>
              {/* text-base (16px) so iOS doesn't zoom the page when the field is focused. */}
              <input
                id="categorize-description"
                type="text"
                value={description}
                maxLength={500}
                placeholder="Add a description"
                onChange={(e) => {
                  setDescription(e.target.value);
                  setDescriptionSaved(false);
                }}
                className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-base text-gray-200 placeholder-gray-500 focus:border-accent focus:ring-1 focus:ring-accent outline-none"
              />
              {descriptionChanged ? (
                pickPending ? (
                  <p className="text-xs text-gray-500">Saved with your pick below.</p>
                ) : (
                  <button
                    type="button"
                    onClick={() => void saveDescription()}
                    disabled={busy}
                    className="rounded-md bg-[#353535] px-3 py-1.5 text-sm text-gray-200 hover:text-white hover:bg-[#404040] transition disabled:opacity-50"
                  >
                    Save description
                  </button>
                )
              ) : descriptionSaved ? (
                <p className="text-xs text-[#50C878] flex items-center gap-1">
                  <Check className="w-3 h-3" aria-hidden /> Saved
                </p>
              ) : null}
            </div>

            {canSplit && !keptOut && (
              <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-3 space-y-2">
                {splitLines.length === 0 ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setSplitLines([{ key: nextSplitKey++, category: "", amount: "" }]);
                      setSplitSaved(false);
                    }}
                    className="flex items-center gap-2 text-sm text-[#50C878] hover:brightness-110 disabled:opacity-50"
                  >
                    <Split className="w-4 h-4" aria-hidden /> Split across categories
                  </button>
                ) : (
                  <>
                    <p className="text-xs text-gray-400">Split across categories</p>
                    {splitLines.map((line, i) => (
                      <div key={line.key} className="flex items-center gap-2">
                        {/* text-base (16px) so iOS doesn't zoom the page when a field is focused. */}
                        <select
                          aria-label={`Split line ${i + 1} category`}
                          value={line.category}
                          onChange={(e) => {
                            const category = e.target.value;
                            setSplitLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, category } : l)));
                            setSplitSaved(false);
                          }}
                          className="min-w-0 flex-1 px-2 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-base text-gray-200 focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                        >
                          <option value="" disabled>
                            Category…
                          </option>
                          {EXPENSE_CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                        <div className="relative w-28 shrink-0">
                          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-base text-gray-500">
                            $
                          </span>
                          <input
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            aria-label={`Split line ${i + 1} amount`}
                            value={line.amount}
                            placeholder="0.00"
                            onChange={(e) => {
                              const amount = e.target.value;
                              setSplitLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, amount } : l)));
                              setSplitSaved(false);
                            }}
                            className="w-full pl-6 pr-2 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-base text-gray-200 tabular-nums placeholder-gray-500 focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSplitLines((ls) => ls.filter((l) => l.key !== line.key));
                            setSplitSaved(false);
                          }}
                          aria-label={`Remove split line ${i + 1}`}
                          className="shrink-0 p-2 rounded-md text-gray-500 hover:text-white transition"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                    {splitLines.length < MAX_SPLIT_LINES && (
                      <button
                        type="button"
                        onClick={() => {
                          setSplitLines((ls) => [...ls, { key: nextSplitKey++, category: "", amount: "" }]);
                          setSplitSaved(false);
                        }}
                        className="flex items-center gap-1.5 text-sm text-gray-300 hover:text-white"
                      >
                        <Plus className="w-4 h-4" aria-hidden /> Add a category
                      </button>
                    )}
                    {splitProblem ? (
                      <p className="text-xs text-red-400">{splitProblem}</p>
                    ) : (
                      <p className="text-xs text-gray-400">
                        The rest, <span className="text-gray-200 tabular-nums">{fmtCents(splitRestCents)}</span>,{" "}
                        {pickPending
                          ? "goes to the category you pick below."
                          : `stays in ${item.category ?? "its category"}.`}
                      </p>
                    )}
                  </>
                )}
                {splitChanged && splitProblem === null ? (
                  pickPending ? (
                    <p className="text-xs text-gray-500">
                      {splitLines.length === 0 ? "The split is removed" : "Saved"} with your pick below.
                    </p>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void saveSplit()}
                      disabled={busy}
                      className="rounded-md bg-[#353535] px-3 py-1.5 text-sm text-gray-200 hover:text-white hover:bg-[#404040] transition disabled:opacity-50"
                    >
                      {splitLines.length === 0 ? "Remove split" : "Save split"}
                    </button>
                  )
                ) : splitSaved ? (
                  <p className="text-xs text-[#50C878] flex items-center gap-1">
                    <Check className="w-3 h-3" aria-hidden /> Saved
                  </p>
                ) : null}
              </div>
            )}

            {item.kind === "transfer" ? (
              item.reviewStatus === "needs_review" ? (
                <div className="space-y-2">
                  <h2 className="text-white font-medium">
                    {item.transferTo === null ? "Which account did this go to?" : "Which account did this come from?"}
                  </h2>
                  <p className="text-xs text-gray-400">
                    {labelFor(item.transferFrom ?? item.transferTo)} — {item.description}. It fills in by itself
                    when the matching {detail?.venmoLeg ? "Venmo" : "bank or card"} record arrives.
                  </p>
                  <div className="grid gap-2">
                    {sidePicker.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        disabled={busy}
                        onClick={() => void setTransferSide(a.id)}
                        className="rounded-xl border border-charcoal-dark bg-[#2C2C2C] px-4 py-3 text-left text-white hover:border-[#50C878]/60 transition disabled:opacity-50"
                      >
                        {a.name}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-gray-300 text-center">
                  {labelFor(item.transferFrom)} → {labelFor(item.transferTo)}
                </p>
              )
            ) : alreadyFiled || (item.reviewStatus === "confirmed" && !changing) ? (
              <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 space-y-3">
                <p className="text-sm text-gray-200 flex items-center gap-2">
                  <Check className="w-4 h-4 text-[#50C878]" />
                  {alreadyFiled
                    ? `Already filed${alreadyFiled.you ? " by you" : alreadyFiled.by ? ` by ${alreadyFiled.by}` : ""} as ${alreadyFiled.category ?? "—"}.`
                    : `Filed as ${item.category ?? "—"}${detail?.reviewedByName ? ` by ${detail.reviewedByName}` : ""}${
                        item.categorizedBy === "guess" ? " (Stash's guess — unconfirmed)" : ""
                      }.`}
                </p>
                {alreadyFiled || changing ? (
                  grid
                ) : (
                  <button
                    type="button"
                    onClick={() => setChanging(true)}
                    className="rounded-md bg-[#353535] px-3 py-2 text-sm text-gray-200 hover:text-white hover:bg-[#404040] transition"
                  >
                    {item.categorizedBy === "guess" ? "Confirm or change" : "Change"}
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {changing && item.reviewStatus === "confirmed" ? (
                  grid
                ) : (
                  <>
                    {merchant && !merchantSetUp && (
                      <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-1.5">
                        <ToggleRow
                          checked={always}
                          onChange={(v) => {
                            setAlways(v);
                            if (v) setAddToShortlist(false);
                          }}
                          label={<>Always file {merchant.displayName} this way</>}
                          description="Next time it's filed without asking."
                        />
                        <ToggleRow
                          checked={addToShortlist}
                          onChange={(v) => {
                            setAddToShortlist(v);
                            if (v) {
                              setAlways(false);
                              // Start from what's stored, so you see what you'd keep.
                              setShortlistPicks(merchant.shortlist.filter((c) => (EXPENSE_CATEGORIES as readonly string[]).includes(c)));
                            }
                          }}
                          label={<>Ask from a shortlist for {merchant.displayName}</>}
                          description="It still asks, with just these to pick from."
                        />
                        {addToShortlist && (
                          <div className="px-3 pt-1 pb-3">
                            <div className="flex flex-wrap gap-2 sm:gap-1.5">
                              {EXPENSE_CATEGORIES.map((c) => {
                                const on = shortlistPicks.includes(c);
                                return (
                                  <button
                                    key={c}
                                    type="button"
                                    aria-pressed={on}
                                    onClick={() =>
                                      setShortlistPicks((list) => (on ? list.filter((x) => x !== c) : [...list, c]))
                                    }
                                    className={`rounded-full border px-3 py-1.5 text-[13px] sm:px-2.5 sm:py-1 sm:text-xs transition ${
                                      on
                                        ? "bg-[#50C878]/15 border-[#50C878]/50 text-[#50C878]"
                                        : "border-charcoal-dark text-gray-400 [@media(hover:hover)]:hover:text-white"
                                    }`}
                                  >
                                    {c}
                                  </button>
                                );
                              })}
                            </div>
                            <p className="mt-2 text-xs text-gray-500">
                              The category you pick below for this purchase is added too.
                            </p>
                          </div>
                        )}
                        <p className="px-3 pt-2 pb-1.5 mt-1 border-t border-charcoal-dark text-xs text-gray-500">
                          Without these, your answer files only this purchase. Manage rules on the{" "}
                          <Link href="/rules" className="text-[#50C878] hover:brightness-110">
                            Rules
                          </Link>{" "}
                          page.
                        </p>
                      </div>
                    )}
                    {primaryChoices.length > 0 && (
                      <div className="grid gap-2">{primaryChoices.map((c) => bigButton(c))}</div>
                    )}
                    {showAll || primaryChoices.length === 0 ? (
                      grid
                    ) : (
                      <button
                        type="button"
                        onClick={() => setShowAll(true)}
                        className="w-full rounded-xl border border-dashed border-charcoal-dark px-4 py-3 text-gray-300 hover:text-white hover:border-gray-500 transition"
                      >
                        Other…
                      </button>
                    )}
                    {merchant && merchantSetUp && (
                      <p className="text-xs text-gray-500 text-center">
                        Change how {merchant.displayName} is filed on the{" "}
                        <Link href="/rules" className="text-[#50C878] hover:brightness-110">
                          Rules
                        </Link>{" "}
                        page.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}

            {keptOut ? (
              <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-3 space-y-2 text-sm">
                <p className="text-gray-200 flex items-center gap-2">
                  <Check className="w-4 h-4 text-[#50C878]" />
                  Kept out of the budget. The account&apos;s balance still counts it.
                </p>
                <div className="flex flex-wrap gap-3">
                  <Link href="/categorize" className="text-[#50C878] hover:brightness-110">
                    Back to Categorize
                  </Link>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void dontCategorize(true)}
                    className="text-gray-300 hover:text-white underline disabled:opacity-50"
                  >
                    Undo
                  </button>
                </div>
              </div>
            ) : (
              item.kind !== "transfer" &&
              detail?.claimed !== true && (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void dontCategorize(false)}
                    className="w-full rounded-xl border border-charcoal-dark bg-[#252525] px-4 py-3 text-gray-300 hover:text-white hover:bg-[#2d2d2d] transition disabled:opacity-50"
                  >
                    Don&apos;t categorize
                  </button>
                  <p className="text-xs text-gray-500 px-1">
                    For something that isn&apos;t really yours — a meal you covered and got paid back for. It stays out of
                    the budget, but {item.account ? labelFor(item.account) : "the account"}&apos;s balance still moves, and
                    Stash won&apos;t ask about it again when the bank posts it.
                  </p>
                </div>
              )
            )}

            {detail && detail.amountHistory.length > 0 && (
              <div className="text-xs text-gray-500 space-y-0.5">
                {detail.amountHistory.map((h, i) => (
                  <p key={i}>
                    {fmtDollars(h.oldAmount)} → {fmtDollars(h.newAmount)} ({amountChangeLabel(h.reason)})
                  </p>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
