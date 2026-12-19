"use client";

import { useEffect, useLayoutEffect, useState, useMemo, useCallback } from "react";
import Link from "next/link";
import { X, Save, Loader2, Pencil, Plus } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import CategorizeBanner from "@/components/CategorizeBanner";
import UnconfirmedChip from "@/components/UnconfirmedChip";
import MonthDropdown from "@/components/MonthDropdown";
import { BudgetHighlightProvider, useBudgetRow } from "@/components/BudgetHighlight";
import BudgetPie, {
  AWAITING_CATEGORY,
  AWAITING_COLOR,
  OVER_TEXT_CLASS,
  type BudgetSlice,
} from "@/components/BudgetPie";
import GlassDropdown from "@/components/GlassDropdown";
import { useSession } from "next-auth/react";
import { useMonth } from "@/contexts/MonthContext";
import { useRefresh } from "@/contexts/RefreshContext";
import { useExpensesData } from "@/contexts/ExpensesDataContext";
import { isUnconfirmed, submitTransfer } from "@/services/transactionsApi";
import type { SheetRow } from "@/services/transactionsApi";
import { useAccounts } from "@/contexts/AccountsContext";
import { CACHE_KEYS, readScopedCache, writeScopedCache } from "@/lib/clientCache";
import { loadBudgets } from "@/lib/budgetLoad";
import type { MonthlyBudgets } from "@/lib/budgetCategoryMigration";
import { buildBudgetSave, resolveBudget } from "@/lib/budgets";
import { daysToShow, isFullYear, rowDay, rowInPeriod } from "@/lib/period";
import { expandSplits } from "@/lib/splits";
import { backdropDismissProps, modalDragHandleProps } from "@/lib/modalBehavior";
import { normalizeExpenseCategoryType } from "@/lib/constants";
import { INCOME, spendingCategories } from "@/lib/categories";
import { useCategories } from "@/contexts/CategoriesContext";
import {
  computeAccountBalances,
  getAccountAnchors,
  getStatementBalanceInputs,
  EXTERNAL_TRANSFER_SOURCES,
  EXTERNAL_TRANSFER_DESTINATIONS,
  type AccountAnchor,
  type StatementBalanceInputs,
} from "@/services/accountBalancesService";
import {
  ResponsiveContainer,
  Tooltip,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";

/* ------------------------------------------------------------------ */
/*  Budget cache (what a month shows is resolved in lib/budgets.ts)    */
/* ------------------------------------------------------------------ */

/**
 * Caches the full budget store in localStorage so the dashboard renders real budget
 * amounts on the first paint of a return visit — mirroring how expenses/transfers are
 * cached in ExpensesDataContext. Without this, budgets sit at $0 until /api/budget lands
 * and every category briefly looks overbudget. Keyed by user id.
 */
function readBudgetCache(userId: string | null): MonthlyBudgets | null {
  const parsed = readScopedCache<MonthlyBudgets>(CACHE_KEYS.budgets, userId);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed;
}

function writeBudgetCache(userId: string | null, data: MonthlyBudgets) {
  writeScopedCache(CACHE_KEYS.budgets, userId, data);
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Per-category totals. `unconfirmed` is the part of `total` whose category no
 * person chose (email sync, plan D2): it COUNTS in the bar — the budget moves
 * now — and is drawn as a lighter hatched share so the guess is never silent.
 *
 * `names` is every category to list (`spendingCategories`), archived ones with
 * spending in the period included, so no purchase is left out of the total.
 */
function buildExpenseTotals(
  rows: SheetRow[],
  names: string[],
): { category: string; total: number; unconfirmed: number }[] {
  const totals = new Map(names.map((category) => [category, { category, total: 0, unconfirmed: 0 }]));
  rows.forEach((r) => {
    const entry = totals.get(r.expenseType);
    if (!entry) return;
    entry.total += r.amount;
    if (isUnconfirmed(r)) entry.unconfirmed += r.amount;
  });
  return [...totals.values()];
}

/**
 * Email purchases waiting for a category with NO guess at all. They're real
 * spending, so they count in the total, on their own "Awaiting category" line
 * rather than in any bar. (Rows with a guess sit in the guessed bar instead.)
 */
function buildAwaitingTotal(rows: SheetRow[]): { total: number; count: number } {
  let total = 0;
  let count = 0;
  rows.forEach((r) => {
    if (r.reviewStatus === "needs_review" && !r.expenseType.trim()) {
      total += r.amount;
      count += 1;
    }
  });
  return { total, count };
}

function lerpColor(a: [number, number, number], b: [number, number, number], t: number): string {
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}

/** Bar color for a category that has spent past its budget. */
const OVER_BUDGET_COLOR = "#FF5C5C";

/**
 * Ramps green -> yellow -> orange across the budget. Red is deliberately absent:
 * spending the whole budget is the plan working, so a category that lands exactly
 * on its number tops out at orange. Red is reserved for `isOverBudget`, which is
 * the only state the ramp cannot reach.
 */
function getProgressColor(pct: number): string {
  const green: [number, number, number] = [80, 200, 120]; // #50C878
  const yellow: [number, number, number] = [242, 192, 55]; // #F2C037
  const orange: [number, number, number] = [255, 138, 61]; // #FF8A3D

  if (pct <= 50) return lerpColor(green, green, 0); // solid green up to 50%
  if (pct < 75) return lerpColor(green, yellow, (pct - 50) / 25); // green -> yellow (50%-75%)
  if (pct < 100) return lerpColor(yellow, orange, (pct - 75) / 25); // yellow -> orange (75%-100%)
  return lerpColor(orange, orange, 0); // at budget, and the cap for unbudgeted rows
}

/**
 * Strictly over, compared in whole cents.
 *
 * Landing exactly on the budget is on-plan and must not flag, but `total` is a
 * float sum of individual expenses, so an exact hit can come out a hair above
 * its budget (400.00000000000006) and a bare `>` would flag it. Comparing
 * rounded cents is what makes "hit it exactly" reliably read as fine.
 *
 * `budget > 0` keeps a category with no budget set out of the state entirely —
 * it has nothing to be over.
 */
function isOverBudget(total: number, budget: number): boolean {
  return budget > 0 && Math.round(total * 100) > Math.round(budget * 100);
}

function formatDateMMDDYY(timestamp?: string): string {
  if (!timestamp) return "\u2014";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "\u2014";
  return d.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "2-digit" });
}

function getWeekStartDate(date: Date): Date {
  const start = new Date(date);
  const day = start.getDay();
  start.setDate(start.getDate() - day);
  start.setHours(0, 0, 0, 0);
  return start;
}

function formatWeekLabel(weekStart: Date): string {
  return `Week of ${weekStart.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
}

function formatLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

type CashPoint = { label: string; spending: number; income: number };

/** Running totals of spending and income, day by day (week by week for Full Year). */
function buildCashLines(rows: SheetRow[], selectedMonth: string): CashPoint[] {
  const isFull = isFullYear(selectedMonth);
  const byKey = new Map<string, { spending: number; income: number }>();
  rows.forEach((r) => {
    const day = rowDay(r);
    if (!day) return;
    const d = new Date(`${day}T00:00:00`);
    const key = isFull ? formatLocalDateKey(getWeekStartDate(d)) : String(d.getDate());
    const bucket = byKey.get(key) ?? { spending: 0, income: 0 };
    bucket[r.expenseType === "Income" ? "income" : "spending"] += r.amount;
    byKey.set(key, bucket);
  });

  const keys = isFull ? Array.from(byKey.keys()).sort() : daysToShow(selectedMonth).map(String);
  let spending = 0;
  let income = 0;
  return keys.map((key) => {
    spending += byKey.get(key)?.spending ?? 0;
    income += byKey.get(key)?.income ?? 0;
    return { label: isFull ? formatWeekLabel(new Date(`${key}T00:00:00`)) : key, spending, income };
  });
}

const fmtDollars = (n: number) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const chartMargin = { top: 6, right: 6, bottom: 6, left: 2 };

const gridStroke = "rgba(255,255,255,0.06)";
const axisStroke = "#9ca3af";

/** Category · Budgeted · Spent · Left, shared by the table's header and rows. */
const BUDGET_GRID = "grid grid-cols-[minmax(0,1fr)_60px_60px_60px] sm:grid-cols-[minmax(0,1fr)_64px_64px_64px] 2xl:grid-cols-[minmax(0,1fr)_74px_74px_74px] gap-x-1 sm:gap-x-2 px-1.5 sm:px-2";
/** Tighter on a computer, and tighter again on a short laptop screen, so the page fits without scrolling. */
const BUDGET_ROW_PAD = "py-[7px] lg:py-[5px] lg:[@media(max-height:820px)]:py-[3px]";

function ColorSquare({ color }: { color: string }) {
  return <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: color }} aria-hidden />;
}

function BudgetRow({
  row,
  color,
  budget,
  striped,
  onOpen,
}: {
  row: { category: string; total: number; unconfirmed: number };
  color: string;
  budget: number;
  striped: boolean;
  onOpen: (category: string) => void;
}) {
  const { lit, rowProps } = useBudgetRow(row.category, row.total > 0);
  const pct = budget > 0 ? (row.total / budget) * 100 : row.total > 0 ? 100 : 0;
  const overBudget = isOverBudget(row.total, budget);
  const barColor = overBudget ? OVER_BUDGET_COLOR : getProgressColor(pct);
  const barWidth = Math.min(pct, 100);
  // The unconfirmed share is drawn at the END of the bar, so the solid part is
  // what a person actually filed. The category's popup says how much it is.
  const unconfirmedWidth = row.total > 0 ? Math.min(barWidth, (row.unconfirmed / row.total) * barWidth) : 0;
  const left = (Math.round(budget * 100) - Math.round(row.total * 100)) / 100;

  return (
    <button
      type="button"
      {...rowProps}
      onClick={() => onOpen(row.category)}
      className={`relative w-full xl:flex-1 ${BUDGET_GRID} ${BUDGET_ROW_PAD} items-center text-left text-sm cursor-pointer transition-colors ${
        lit ? "bg-[#3a3a3a]" : `hover:bg-[#333] ${striped ? "bg-[#2C2C2C]" : "bg-[#252525]"}`
      }`}
    >
      <span className="flex items-center gap-1.5 sm:gap-2 min-w-0">
        <ColorSquare color={color} />
        <span className="min-w-0 truncate text-gray-300">{row.category}</span>
      </span>
      <span className="text-right text-gray-400 tabular-nums text-xs">{fmtDollars(budget)}</span>
      <span className="text-right text-gray-200 tabular-nums text-xs">{fmtDollars(row.total)}</span>
      <span className={`text-right tabular-nums text-xs ${overBudget ? OVER_TEXT_CLASS : "text-white"}`}>
        {budget <= 0 ? "\u2014" : left < 0 ? `-${fmtDollars(-left)}` : fmtDollars(left)}
      </span>
      <span className="absolute inset-x-1.5 sm:inset-x-2 bottom-1 lg:bottom-0.5 h-0.5 rounded-full bg-[#1a1a1a] overflow-hidden">
        <span className="flex h-full" style={{ width: `${barWidth}%` }}>
          <span
            className="block h-full rounded-l-full transition-all duration-500"
            style={{
              width: `${barWidth > 0 ? ((barWidth - unconfirmedWidth) / barWidth) * 100 : 0}%`,
              backgroundColor: barColor,
            }}
          />
          {unconfirmedWidth > 0 && (
            <span
              className="block h-full rounded-r-full transition-all duration-500 opacity-60"
              title="Includes purchases whose category is Stash's guess"
              style={{
                width: `${(unconfirmedWidth / barWidth) * 100}%`,
                backgroundImage: `repeating-linear-gradient(135deg, ${barColor} 0 3px, transparent 3px 5px)`,
              }}
            />
          )}
        </span>
      </span>
    </button>
  );
}

/** Purchases with no category yet: they count in the total, so they get a row and a slice. */
function AwaitingRow({ total, count }: { total: number; count: number }) {
  const { lit, rowProps } = useBudgetRow(AWAITING_CATEGORY, total > 0);
  return (
    <Link
      href="/categorize"
      {...rowProps}
      className={`w-full xl:flex-1 ${BUDGET_GRID} ${BUDGET_ROW_PAD} items-center text-sm text-yellow-100 transition-colors ${
        lit ? "bg-yellow-400/15" : "bg-yellow-400/5 hover:bg-yellow-400/10"
      }`}
    >
      <span className="col-span-2 flex items-center gap-1.5 sm:gap-2 min-w-0">
        <ColorSquare color={AWAITING_COLOR} />
        <span className="min-w-0 truncate">
          {AWAITING_CATEGORY} ({count})
        </span>
      </span>
      <span className="text-right tabular-nums text-xs">{fmtDollars(total)}</span>
    </Link>
  );
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export default function BudgetPage() {
  const { selectedMonth, thisMonth } = useMonth();
  const { refreshKey, triggerRefresh } = useRefresh();
  const { allRows, allTransfers, firstMonth, loading, error } = useExpensesData();
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;
  const { activeAccounts, labelFor } = useAccounts();
  const { categories, colorFor, editable: ownCategories, error: categoriesError } = useCategories();

  // Filled from the cache by the layout effect below, before the first paint —
  // not here, where it would differ from the server's render (which can't see
  // localStorage) and break hydration. See ExpensesDataContext.
  const [allBudgets, setAllBudgets] = useState<MonthlyBudgets | null>(null);
  // True only once budgets are confirmed loaded from the server this session. Cached budgets
  // are shown immediately, but editing/saving stays blocked until this is true — a save writes
  // the whole month, seeded from what it shows, so it must not start from a stale cache.
  const [budgetsConfirmed, setBudgetsConfirmed] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  // True while a budget load (including its automatic retries) is in flight.
  const [budgetLoadPending, setBudgetLoadPending] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [editBudgetValue, setEditBudgetValue] = useState("");

  const [incomeCardMode, setIncomeCardMode] = useState<"income" | "transfers">("income");
  const [showTransferForm, setShowTransferForm] = useState(false);
  const [tfFrom, setTfFrom] = useState("");
  const [tfTo, setTfTo] = useState("");
  const [tfAmount, setTfAmount] = useState("");
  const [tfStatus, setTfStatus] = useState<"idle" | "submitting" | "error">("idle");
  const [tfError, setTfError] = useState("");
  const [accountAnchors, setAccountAnchors] = useState<AccountAnchor[]>([]);
  const [statementInputs, setStatementInputs] = useState<StatementBalanceInputs | null>(null);

  const rows = useMemo(
    () => allRows.filter((r) => rowInPeriod(r, selectedMonth)),
    [allRows, selectedMonth]
  );
  const transfers = useMemo(
    () => allTransfers.filter((t) => rowInPeriod(t, selectedMonth)),
    [allTransfers, selectedMonth]
  );

  const budgetGoals = useMemo(
    () => resolveBudget(selectedMonth, allBudgets, firstMonth, categories),
    [selectedMonth, allBudgets, firstMonth, categories]
  );

  useEffect(() => {
    setBudgetLoadPending(true);
    // loadBudgets retries a network error / non-JSON body twice (~1s, ~4s) before
    // reporting it; a 401 or a JSON { error } is reported at once. Its cancel
    // function is this effect's `cancelled` guard: it clears a pending retry and
    // nothing below runs after it.
    return loadBudgets((outcome) => {
      setBudgetLoadPending(false);
      if (outcome.kind !== "ok") {
        // A failed GET (e.g. Neon cold-start/hiccup) is never real budget data.
        // Keep any cache-hydrated budgets on screen (don't blank back to
        // $0/overbudget), but budgetsConfirmed stays false so editing stays
        // blocked — otherwise the next save would overwrite the stored budgets.
        // A budgetError already showing stays up through a retry's attempts and
        // clears only on success, so the banner doesn't flicker.
        setBudgetError(
          outcome.kind === "rejected" && outcome.error !== null
            ? `Couldn't load saved budgets: ${outcome.error}`
            : "Couldn't load saved budgets. Refresh before editing — saving now would overwrite them."
        );
        return;
      }
      // The old one-time "import budgets from localStorage" migration is gone.
      // It read an unscoped key, so on a shared browser it would have pushed a
      // previous user's local budget into a new user's Neon store.
      setAllBudgets(outcome.budgets);
      writeBudgetCache(userId, outcome.budgets);
      setBudgetsConfirmed(true);
      setBudgetError(null);
    });
  }, [refreshKey, userId]);

  // The banner shows one error at a time; a budget error takes precedence.
  // Categories matter only with none to show: a cached list still works.
  const loadError = budgetError ?? error ?? (categories.length === 0 ? categoriesError : null);
  const hasLoadError = loadError !== null;
  // What the page is showing instead: a budget error leaves the cached budgets
  // up, an expenses error the rows ExpensesDataContext already had.
  const showingSavedCopy =
    budgetError !== null ? allBudgets !== null : allRows.length > 0 || allTransfers.length > 0;

  // While a load error is showing, try again the moment it could succeed: when
  // the app returns to the foreground (an iOS PWA resumed from the background)
  // or the browser says the network is back. triggerRefresh reloads expenses
  // too, so one success clears both errors.
  useEffect(() => {
    if (!hasLoadError) return;
    const onOnline = () => triggerRefresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") triggerRefresh();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [hasLoadError, triggerRefresh]);

  // Show this user's cached budgets before the first paint, and drop the
  // previous user's if the signed-in user changes.
  useLayoutEffect(() => {
    setAllBudgets(readBudgetCache(userId));
    setBudgetsConfirmed(false);
  }, [userId]);

  useEffect(() => {
    let cancelled = false;
    getAccountAnchors()
      .then((anchors) => {
        if (cancelled) return;
        setAccountAnchors(anchors);
      })
      .catch(() => {
        if (cancelled) return;
        setAccountAnchors([]);
      });
    // On failure balances fall back to logged entries alone.
    getStatementBalanceInputs()
      .then((inputs) => {
        if (!cancelled) setStatementInputs(inputs);
      })
      .catch(() => {
        if (!cancelled) setStatementInputs(null);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  useEffect(() => {
    if (!selectedCategory) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") setSelectedCategory(null); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedCategory]);

  // The month can move on by itself when a page left open comes back in a new
  // one (MonthProvider). An open category must not save into that month.
  useEffect(() => setSelectedCategory(null), [selectedMonth]);

  /* ---------- derived data ---------- */

  // A purchase split across categories counts each piece in its own
  // (lib/splits.ts). Category math only: totals, the ring, a category's list.
  // An old name (Beauty) reads as its new one only until the household has its
  // own categories; after that the name may be one it made (lib/categoriesDb.ts).
  const budgetRows = useMemo(() => {
    const pieces = expandSplits(rows);
    if (ownCategories) return pieces;
    return pieces.map((r) => ({ ...r, expenseType: normalizeExpenseCategoryType(r.expenseType) }));
  }, [rows, ownCategories]);
  const expenseData = useMemo(() => {
    const spentIn = budgetRows
      .map((r) => r.expenseType)
      .filter((c) => c.trim() !== "" && c !== INCOME);
    return buildExpenseTotals(budgetRows, spendingCategories(categories, Object.keys(budgetGoals), spentIn));
  }, [budgetRows, categories, budgetGoals]);
  const awaiting = useMemo(() => buildAwaitingTotal(rows), [rows]);
  // Total = every category bar (unconfirmed shares included) + the Awaiting
  // line, so the header always equals what's drawn below it.
  const expenseTotal = expenseData.reduce((s, r) => s + r.total, 0) + awaiting.total;
  const totalBudget = Object.values(budgetGoals).reduce((s, n) => s + n, 0);
  const incomeTransactions = useMemo(() => {
    return rows
      .filter((r) => r.expenseType === "Income")
      .sort((a, b) => {
        const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return tB - tA;
      });
  }, [rows]);
  const incomeTotal = incomeTransactions.reduce((sum, r) => sum + r.amount, 0);

  const sortedTransfers = useMemo(() => {
    return [...transfers].sort((a, b) => {
      const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
      return tB - tA;
    });
  }, [transfers]);
  const transfersTotal = sortedTransfers.reduce((sum, r) => sum + r.amount, 0);

  const categoryTransactions = useMemo(() => {
    if (!selectedCategory) return [];
    return budgetRows
      .filter((r) => r.expenseType === selectedCategory)
      .sort((a, b) => {
        const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return tB - tA;
      });
  }, [budgetRows, selectedCategory]);
  /** The category's unconfirmed share, as its bar draws it (`buildExpenseTotals`). */
  const categoryUnconfirmed = useMemo(
    () => categoryTransactions.reduce((sum, r) => (isUnconfirmed(r) ? sum + r.amount : sum), 0),
    [categoryTransactions],
  );

  /** The Budget Usage ring. Uncategorized purchases count in the total, so they get a slice too. */
  const budgetSlices: BudgetSlice[] = useMemo(
    () => [
      ...expenseData.map((d) => ({
        category: d.category,
        value: d.total,
        color: colorFor(d.category),
      })),
      ...(awaiting.total > 0 ? [{ category: AWAITING_CATEGORY, value: awaiting.total, color: AWAITING_COLOR }] : []),
    ],
    [expenseData, awaiting.total, colorFor],
  );

  const cashLines = useMemo(() => buildCashLines(rows, selectedMonth), [rows, selectedMonth]);

  const accountBalances = useMemo(() => {
    return computeAccountBalances(
      allRows,
      allTransfers,
      accountAnchors,
      activeAccounts,
      statementInputs,
    );
  }, [allRows, allTransfers, accountAnchors, activeAccounts, statementInputs]);

  // Balances are keyed by account id; resolve to display names for rendering.
  const visibleAccountBalances = useMemo(() => {
    return Object.entries(accountBalances)
      .filter(([, balance]) => Math.abs(balance) >= 0.005)
      .map(([accountId, balance]) => [labelFor(accountId), balance] as const);
  }, [accountBalances, labelFor]);

  // Transfers can also involve money entering or leaving the tracked accounts,
  // so the pickers combine the user's accounts with those external labels.
  const transferFromOptions = useMemo(
    () => [
      ...activeAccounts.map((a) => ({ value: a.id, label: a.name })),
      ...EXTERNAL_TRANSFER_SOURCES.map((label) => ({ value: label, label })),
    ],
    [activeAccounts],
  );
  const transferToOptions = useMemo(
    () => [
      ...activeAccounts.map((a) => ({ value: a.id, label: a.name })),
      ...EXTERNAL_TRANSFER_DESTINATIONS.map((label) => ({ value: label, label })),
    ],
    [activeAccounts],
  );

  /* ---------- actions ---------- */

  const openCategory = useCallback((cat: string) => {
    setSelectedCategory(cat);
    setEditBudgetValue(String(budgetGoals[cat] ?? 0));
  }, [budgetGoals]);

  /** Resolves true once the budget is persisted, so Enter can close the modal on success only. */
  const handleSaveBudget = useCallback(async (): Promise<boolean> => {
    if (!selectedCategory || isFullYear(selectedMonth)) return false;
    // A save writes the whole month (the server merges it in; no other month is
    // touched). If budgets haven't finished loading we don't have its other
    // categories, so writing now would zero them. Refuse and say to refresh.
    if (!budgetsConfirmed || allBudgets === null) {
      setBudgetError(
        "Budgets haven't loaded yet. Refresh the page before editing to avoid overwriting your saved budgets."
      );
      return false;
    }
    const num = parseFloat(editBudgetValue.replace(/,/g, ""));
    const amount = Number.isNaN(num) ? 0 : num;
    try {
      const res = await fetch("/api/budget", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildBudgetSave(allBudgets, selectedMonth, selectedCategory, amount, thisMonth, categories)),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const msg =
          typeof body?.error === "string"
            ? body.error
            : `Save failed (${res.status}). Check Vercel logs if deployed.`;
        setBudgetError(msg);
        return false;
      }
      if (body === null) {
        // Saved, but the answer was cut off: load what's stored.
        triggerRefresh();
      } else {
        setAllBudgets(body as MonthlyBudgets);
        writeBudgetCache(userId, body);
      }
      setBudgetError(null);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to save budget. Try again.";
      setBudgetError(msg);
      return false;
    }
  }, [selectedCategory, selectedMonth, editBudgetValue, allBudgets, budgetsConfirmed, userId, thisMonth, triggerRefresh, categories]);

  const handleSubmitTransfer = useCallback(async () => {
    const num = parseFloat(tfAmount.replace(/,/g, ""));
    if (!tfFrom.trim() || !tfTo.trim() || Number.isNaN(num) || num <= 0) {
      setTfStatus("error");
      setTfError("Choose from and to accounts and enter a valid amount.");
      return;
    }
    setTfStatus("submitting");
    setTfError("");
    try {
      await submitTransfer({
        transferFrom: tfFrom.trim(),
        transferTo: tfTo.trim(),
        amount: num,
      });
      setTfFrom("");
      setTfTo("");
      setTfAmount("");
      setTfStatus("idle");
      setShowTransferForm(false);
      triggerRefresh();
    } catch (err) {
      setTfStatus("error");
      setTfError(err instanceof Error ? err.message : "Failed to submit transfer.");
    }
  }, [tfFrom, tfTo, tfAmount, triggerRefresh]);


  /* ---------- render ---------- */

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center min-h-[40vh] text-gray-400">Preparing Budget</div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      {/* The screen's height less DashboardLayout's padding (and, installed, its bottom bar). */}
      <div className="space-y-4 xl:flex xl:flex-col xl:min-h-[calc(100dvh-3rem)] xl:standalone:min-h-[calc(100dvh-8rem)]">
        {/* One line on every phone: the controls shrink, never wrap below the title. */}
        <div className="flex items-center justify-between gap-2 sm:gap-3">
          <h1 className="text-2xl font-semibold text-white shrink-0">Budget</h1>
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <MonthDropdown />
          </div>
        </div>

        <CategorizeBanner />

        {loadError !== null && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 px-4 py-2 text-sm flex items-start justify-between gap-3">
            <div className="min-w-0">
              {loadError}
              <span className="block mt-1 text-gray-400">
                {showingSavedCopy
                  ? `Showing your last saved data.${budgetsConfirmed ? "" : " Editing is locked until it reloads."}`
                  : "No saved copy on this device yet."}
              </span>
            </div>
            <button
              type="button"
              onClick={triggerRefresh}
              className="shrink-0 inline-flex items-center gap-1.5 rounded-md border border-red-500/40 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20 transition-colors"
            >
              {budgetLoadPending && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
              Retry
            </button>
          </div>
        )}

        {/* On a computer the grid fills the screen and never outgrows it: the
            Budget table's rows share the height, the chart takes what the ring
            leaves, and long account or income lists scroll inside their cards
            (the xl:absolute columns add no height of their own). Below lg the
            column wrappers dissolve (`contents`) and each card's order-N sets
            the phone's order. */}
        <BudgetHighlightProvider period={selectedMonth}>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1.15fr)_minmax(0,1fr)] xl:flex-1 xl:max-h-[880px]">
          {/* Left column: the Budget table, the ring's legend */}
          <div className="order-1 lg:order-none">
            <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col xl:h-full">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold flex items-center gap-1">
                  Budget
                  <Link
                    href="/settings/categories"
                    title="Manage categories"
                    aria-label="Manage categories"
                    className="p-1.5 -my-1.5 rounded-lg text-gray-400 hover:text-white transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden />
                  </Link>
                </h2>
                <span className="text-sm font-semibold text-white whitespace-nowrap">
                  {fmtDollars(expenseTotal)}{" "}
                  <span className="text-gray-400 font-normal">/</span>{" "}
                  {fmtDollars(totalBudget)}
                </span>
              </div>

              <div className="p-2 sm:p-3 flex-1 min-h-0 bg-[#252525] xl:flex xl:flex-col">
                {totalBudget <= 0 && (
                  <p className="text-gray-400 text-sm py-2 text-center mb-2">
                    No budget set for this month. Click a category to set one.
                  </p>
                )}

                <div
                  className={`${BUDGET_GRID} pb-2 text-gray-500 text-[11px] font-medium uppercase tracking-wide border-b border-charcoal-dark`}
                >
                  <span>Category</span>
                  <span className="text-right">Budgeted</span>
                  <span className="text-right">Spent</span>
                  <span className="text-right">Left</span>
                </div>

                {/* A long category list scrolls here on a computer (the page never outgrows the screen). */}
                <div className="xl:flex-1 xl:min-h-0 xl:overflow-y-auto xl:flex xl:flex-col">
                  {expenseData.map((row, index) => (
                      <BudgetRow
                        key={row.category}
                        row={row}
                        color={colorFor(row.category)}
                        budget={budgetGoals[row.category] ?? 0}
                        striped={index % 2 === 0}
                        onOpen={openCategory}
                      />
                    ))}
                  {awaiting.count > 0 && <AwaitingRow total={awaiting.total} count={awaiting.count} />}
                </div>
              </div>
            </div>
          </div>

          {/* Middle column: the ring on top of Spending & Income */}
          <div className="contents lg:block xl:relative">
          <div className="contents lg:flex lg:flex-col lg:gap-4 xl:absolute xl:inset-0">
            <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col shrink-0 order-2 lg:order-none">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark">
                <h2 className="text-white font-semibold">Budget Usage</h2>
              </div>
              <div className="p-2 bg-[#252525]">
                {totalBudget <= 0 ? (
                  <div className="flex items-center justify-center h-60 text-gray-400 text-sm">
                    Set a budget to see the chart.
                  </div>
                ) : (
                  <BudgetPie slices={budgetSlices} spent={expenseTotal} budget={totalBudget} />
                )}
              </div>
            </div>

            <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col order-4 lg:order-none xl:flex-1">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold whitespace-nowrap">Spending &amp; Income</h2>
                <div className="flex items-center gap-3 text-xs text-gray-400">
                  <span className="flex items-center gap-1.5">
                    <span className="w-3 h-0.5 rounded-full bg-[#4EA8FF]" aria-hidden />
                    Spending
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="w-3 h-0.5 rounded-full bg-[#50C878]" aria-hidden />
                    Income
                  </span>
                </div>
              </div>
              <div className="pt-3 pr-4 pb-1 pl-0 h-[280px] xl:h-auto xl:flex-1 xl:min-h-0 min-w-0 bg-[#252525] flex flex-col">
                {cashLines.length === 0 ? (
                  <p className="text-gray-400 text-sm flex items-center justify-center h-full">Nothing to show for this period.</p>
                ) : (
                  <div className="relative flex-1 min-h-0 w-full">
                    <div className="absolute inset-0 -left-1">
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={cashLines} margin={chartMargin}>
                          <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                          <XAxis dataKey="label" stroke={axisStroke} tick={{ fill: "#9ca3af", fontSize: 11 }} />
                          <YAxis
                            stroke={axisStroke}
                            tick={{ fill: "#9ca3af", fontSize: 11 }}
                            tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                          />
                          <Tooltip
                            formatter={(value: number, name: string) => [fmtDollars(Number(value)), name]}
                            labelFormatter={(label) => (isFullYear(selectedMonth) ? label : `Through day ${label}`)}
                            contentStyle={{
                              backgroundColor: "#2F2F2F",
                              border: "1px solid #474747",
                              borderRadius: "8px",
                              color: "#e5e7eb",
                            }}
                            labelStyle={{ color: "#CCCCCC" }}
                          />
                          <Line type="stepAfter" dataKey="income" stroke="#50C878" strokeWidth={2} dot={false} name="Income" />
                          <Line type="stepAfter" dataKey="spending" stroke="#4EA8FF" strokeWidth={2} dot={false} name="Spending" />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
          </div>

          {/* Right column: Account Balances on top of Income / Transfers (side by side while there are only two columns) */}
          <div className="contents lg:block lg:col-span-2 xl:col-span-1 xl:relative">
          <div className="contents lg:grid lg:grid-cols-2 lg:items-start lg:gap-4 xl:flex xl:flex-col xl:items-stretch xl:absolute xl:inset-0">
            <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col order-5 lg:order-none xl:min-h-[200px]">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3 shrink-0">
                <h2 className="text-white font-semibold">Account Balances</h2>
              </div>
              <div className="p-3 flex-1 min-h-0 xl:overflow-y-auto scrollbar-glass bg-[#252525]">
                <div className="overflow-x-auto -mx-2">
                  {visibleAccountBalances.length === 0 ? (
                    <p className="text-gray-400 text-sm px-2 py-2">No accounts with a non-zero balance.</p>
                  ) : (
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-gray-400 border-b border-charcoal-dark">
                          <th className="pb-1.5 pr-2 pl-2">Account</th>
                          <th className="pb-1.5 text-right pr-2">Balance</th>
                        </tr>
                      </thead>
                      <tbody className="text-white">
                        {visibleAccountBalances.map(([name, balance], index) => (
                          <tr
                            key={name}
                            className={`border-b border-charcoal-dark/80 ${index % 2 === 0 ? "bg-[#2C2C2C]" : "bg-[#252525]"}`}
                          >
                            <td className="py-1.5 lg:py-1 pr-2 pl-2 text-gray-200">{name}</td>
                            <td className="py-1.5 lg:py-1 text-right pr-2 tabular-nums">
                              {balance < 0 ? `(${fmtDollars(Math.abs(balance))})` : fmtDollars(balance)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>

            <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col order-3 lg:order-none xl:min-h-[130px] xl:shrink-[1000]">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setIncomeCardMode("income")}
                    className={`px-3 py-1 rounded-md text-sm font-semibold transition-colors ${
                      incomeCardMode === "income"
                        ? "bg-[#252525] text-white"
                        : "text-gray-400 hover:text-white"
                    }`}
                  >
                    Income
                  </button>
                  <button
                    type="button"
                    onClick={() => setIncomeCardMode("transfers")}
                    className={`px-3 py-1 rounded-md text-sm font-semibold transition-colors ${
                      incomeCardMode === "transfers"
                        ? "bg-[#252525] text-white"
                        : "text-gray-400 hover:text-white"
                    }`}
                  >
                    Transfers
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  {incomeCardMode === "transfers" && (
                    <button
                      type="button"
                      onClick={() => setShowTransferForm((v) => !v)}
                      className="p-1 rounded-md text-gray-400 hover:text-[#50C878] hover:bg-[#252525] transition-colors"
                      aria-label="Add transfer"
                    >
                      <Plus className="w-5 h-5" />
                    </button>
                  )}
                  <span className="text-sm font-semibold text-white whitespace-nowrap">
                    Total: {fmtDollars(incomeCardMode === "income" ? incomeTotal : transfersTotal)}
                  </span>
                </div>
              </div>
              <div className="px-4 py-3 flex-1 min-h-0 xl:overflow-y-auto scrollbar-glass bg-[#252525]">
                {incomeCardMode === "income" ? (
                  <div className="text-sm -mx-2">
                    {incomeTransactions.length === 0 ? (
                      <p className="text-gray-400 px-2 py-2">No income entries for this period.</p>
                    ) : (
                      incomeTransactions.map((row, index) => (
                        <div
                          key={`${row.timestamp ?? index}-${row.amount}-${row.description}`}
                          className={`flex justify-between items-baseline gap-3 text-white px-2 py-1.5 ${index % 2 === 0 ? "bg-[#2C2C2C]" : "bg-[#252525]"}`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="text-gray-200">{row.description.trim() || "Income"}</span>
                            <span className="text-gray-500 text-xs ml-2 shrink-0">{formatDateMMDDYY(row.timestamp)}</span>
                          </span>
                          <span className="text-right shrink-0">
                            {fmtDollars(row.amount)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                ) : (
                  <div className="text-sm -mx-2">
                    {showTransferForm && (
                      <div className="mx-2 mb-3 p-3 rounded-lg bg-[#1e1e1e] border border-charcoal-dark space-y-2">
                        <div className="flex flex-col sm:flex-row gap-2">
                          <GlassDropdown
                            value={tfFrom}
                            onChange={setTfFrom}
                            options={transferFromOptions}
                            placeholder="From…"
                            className="flex-1 min-w-0"
                            aria-label="Transfer from"
                          />
                          <GlassDropdown
                            value={tfTo}
                            onChange={setTfTo}
                            options={transferToOptions}
                            placeholder="To…"
                            className="flex-1 min-w-0"
                            aria-label="Transfer to"
                          />
                          <input
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            value={tfAmount}
                            onChange={(e) => setTfAmount(e.target.value)}
                            placeholder="Amount"
                            className="w-full sm:w-28 shrink-0 px-2.5 py-1.5 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none tabular-nums"
                          />
                        </div>
                        {tfStatus === "error" && (
                          <p className="text-xs text-red-400">{tfError}</p>
                        )}
                        <div className="flex gap-2 pt-1">
                          <button
                            type="button"
                            onClick={handleSubmitTransfer}
                            disabled={tfStatus === "submitting"}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent text-white text-sm font-medium hover:bg-accent-dark disabled:opacity-50 transition-colors"
                          >
                            {tfStatus === "submitting" ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Save className="w-3.5 h-3.5" />
                            )}
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setShowTransferForm(false);
                              setTfStatus("idle");
                              setTfError("");
                              setTfFrom("");
                              setTfTo("");
                              setTfAmount("");
                            }}
                            className="px-3 py-1.5 rounded-lg text-gray-400 text-sm hover:text-white transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {sortedTransfers.length === 0 ? (
                      <p className="text-gray-400 px-2 py-2">No transfers for this period.</p>
                    ) : (
                      sortedTransfers.map((row, index) => {
                        // Both legs hold an account id (or an external label
                        // like "Paycheck"); labelFor resolves either.
                        const from = labelFor(row.transferFrom) || "—";
                        const to = labelFor(row.transferTo) || "—";
                        const legacy = row.description?.trim();
                        return (
                        <div
                          key={`${row.timestamp ?? index}-${row.amount}-${from}-${to || legacy || ""}`}
                          className={`flex justify-between items-baseline gap-3 text-white px-2 py-1.5 ${index % 2 === 0 ? "bg-[#2C2C2C]" : "bg-[#252525]"}`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="text-gray-200 inline-flex items-center gap-1.5">
                              <span>{from}</span>
                              <span className="text-gray-500">→</span>
                              <span>{to}</span>
                            </span>
                            {legacy && (
                              <span className="text-gray-500 text-xs ml-2">({legacy})</span>
                            )}
                            <span className="text-gray-500 text-xs ml-2 shrink-0">{formatDateMMDDYY(row.timestamp)}</span>
                          </span>
                          <span className="text-right shrink-0">
                            {fmtDollars(row.amount)}
                          </span>
                        </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
          </div>
        </div>
        </BudgetHighlightProvider>

        {/* ==================== Category detail modal ==================== */}
        {selectedCategory && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
            {...backdropDismissProps(() => setSelectedCategory(null))}
            role="dialog"
            aria-modal="true"
            aria-labelledby="budget-modal-title"
          >
            <div
              className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden flex flex-col w-full max-w-lg max-h-[80vh] shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal header */}
              <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3 shrink-0">
                <h2 id="budget-modal-title" className="text-white font-semibold truncate">
                  {selectedCategory}
                  <span className="ml-2 font-medium text-gray-300">
                    &mdash; Spent: {fmtDollars(expenseData.find((d) => d.category === selectedCategory)?.total ?? 0)}
                    {" "}
                    / Budget: {fmtDollars(budgetGoals[selectedCategory] ?? 0)}
                  </span>
                </h2>
                <button
                  type="button"
                  onClick={() => setSelectedCategory(null)}
                  className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-charcoal transition-colors shrink-0"
                  aria-label="Close"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-4 flex-1 min-h-0 overflow-y-auto">
                {/* Budget edit row: single months only, and not a category archived by then */}
                {!isFullYear(selectedMonth) && selectedCategory in budgetGoals && (
                  <div className="flex items-center gap-2 mb-4 pb-4 border-b border-charcoal-dark">
                    <label htmlFor="modal-budget-input" className="text-sm text-gray-300 shrink-0">
                      Monthly budget:
                    </label>
                    <div className="flex items-center gap-2 flex-1 min-w-0">
                      <span className="text-gray-400">$</span>
                      <input
                        id="modal-budget-input"
                        type="text"
                        inputMode="decimal"
                        value={editBudgetValue}
                        onChange={(e) => setEditBudgetValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          // Enter saves and closes; the Save button saves and stays open.
                          void handleSaveBudget().then((saved) => {
                            if (saved) setSelectedCategory(null);
                          });
                        }}
                        disabled={!budgetsConfirmed}
                        className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 focus:border-accent focus:ring-1 focus:ring-accent outline-none text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                      />
                      <button
                        type="button"
                        onClick={handleSaveBudget}
                        disabled={!budgetsConfirmed}
                        title={!budgetsConfirmed ? "Budgets are still loading — refresh before editing" : undefined}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent text-white text-sm font-medium hover:bg-accent-dark transition-colors shrink-0 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-accent"
                      >
                        <Save className="w-3.5 h-3.5" />
                        Save
                      </button>
                    </div>
                  </div>
                )}

                {/* Transactions list */}
                <div className="text-sm -mx-2">
                  <h3 className="text-gray-400 text-xs font-medium uppercase tracking-wide px-2 mb-2">
                    Transactions
                  </h3>
                  {categoryUnconfirmed > 0 && (
                    <p className="px-2 mb-2 text-xs text-yellow-200/80">
                      Includes {fmtDollars(categoryUnconfirmed)} unconfirmed — Stash guessed these categories (the
                      dashed end of the bar). Tap &ldquo;unconfirmed&rdquo; to confirm or change one.
                    </p>
                  )}
                  {categoryTransactions.length === 0 ? (
                    <p className="text-gray-400 px-2 py-2">No transactions in this category for this period.</p>
                  ) : (
                    categoryTransactions.map((row, index) => (
                      <div
                        key={`${row.timestamp ?? index}-${row.amount}-${row.description}`}
                        className={`flex justify-between items-baseline gap-3 text-white px-2 py-1.5 ${
                          index % 2 === 0 ? "bg-[#2C2C2C]" : "bg-[#252525]"
                        }`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="text-gray-200">{row.description.trim() || "\u2014"}</span>
                          <span className="text-gray-500 text-xs ml-2 shrink-0">{formatDateMMDDYY(row.timestamp)}</span>
                          {isUnconfirmed(row) && <UnconfirmedChip transactionId={row.rowId} className="ml-2" />}
                          {row.splitOf !== undefined && row.rowId && (
                            <Link
                              href={`/categorize/${encodeURIComponent(row.rowId)}`}
                              className="ml-2 text-xs text-gray-400 underline decoration-dotted underline-offset-2 hover:text-white"
                              title="Split across categories. Tap to change the split."
                            >
                              split of {fmtDollars(row.splitOf)}
                            </Link>
                          )}
                        </span>
                        <span className="text-right shrink-0">{fmtDollars(row.amount)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
