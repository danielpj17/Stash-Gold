"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSession } from "next-auth/react";
import DashboardLayout from "@/components/DashboardLayout";
import MonthDropdown from "@/components/MonthDropdown";
import DateField from "@/components/DateField";
import InvestmentsSection, { type InvestmentsData } from "@/components/InvestmentsSection";
import NetWorthHero from "@/components/netWorth/NetWorthHero";
import NetWorthTiles from "@/components/netWorth/NetWorthTiles";
import NetWorthChart from "@/components/netWorth/NetWorthChart";
import AccountBalanceCards from "@/components/netWorth/AccountBalanceCards";
import { backdropDismissProps, handleModalEnterKey, modalDragHandleProps } from "@/lib/modalBehavior";
import { useMonth } from "@/contexts/MonthContext";
import { useRefresh } from "@/contexts/RefreshContext";
import { useExpensesData } from "@/contexts/ExpensesDataContext";
import { useAccounts } from "@/contexts/AccountsContext";
import { rowMatchesMonth, transferMatchesMonth } from "@/services/transactionsApi";
import { summarizeCashFlow } from "@/services/netWorthService";
import {
  computeAccountBalances,
  getAccountAnchors,
  getStatementBalanceInputs,
  type AccountAnchor,
  type StatementBalanceInputs,
} from "@/services/accountBalancesService";
import { buildNetWorthItems, summarizeNetWorth } from "@/lib/netWorth/items";
import { changeSince, momBaseline, withLiveToday, ytdBaseline } from "@/lib/netWorth/chart";
import type { NetWorthHistory } from "@/lib/netWorth/history";
import { CACHE_KEYS, readScopedCache, writeScopedCache } from "@/lib/clientCache";
import {
  ASSET_CATEGORIES,
  LIABILITY_CATEGORIES,
  PIE_COLORS,
} from "@/lib/constants";
import {
  ResponsiveContainer,
  Tooltip,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";

type ManualItem = {
  id: string;
  name: string;
  value: number;
  category: string;
  acquisition_date?: string | null;
  details?: Record<string, unknown>;
  updated_at?: string;
};

type ManualFormState = {
  id?: string;
  name: string;
  value: string;
  category: string;
  acquisitionDate: string;
  details: Record<string, string>;
};

type GrowthPoint = {
  month: string;
  label: string;
  sheetsNetChange: number | null;
};

const fmtCurrency = (n: number) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function parseMonthFromRow(row: { month?: string; timestamp?: string }): string | null {
  if (row.timestamp) {
    const d = new Date(row.timestamp);
    if (!Number.isNaN(d.getTime())) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      return `${y}-${m}`;
    }
  }

  const raw = String(row.month ?? "").trim().toLowerCase();
  if (!raw) return null;

  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 1 && numeric <= 12) {
    return `2026-${String(numeric).padStart(2, "0")}`;
  }

  const monthNames = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];

  for (let i = 0; i < monthNames.length; i += 1) {
    if (!raw.includes(monthNames[i])) continue;
    const parsedYear = Number(raw.replace(/[^0-9]/g, ""));
    const year = Number.isFinite(parsedYear) && parsedYear > 1900 ? parsedYear : 2026;
    return `${year}-${String(i + 1).padStart(2, "0")}`;
  }

  return null;
}

function lastSixMonthKeys(): string[] {
  const out: string[] = [];
  const d = new Date();
  d.setDate(1);
  for (let i = 5; i >= 0; i -= 1) {
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

function monthLabel(key: string): string {
  const [year, month] = key.split("-");
  const d = new Date(Number(year), Number(month) - 1, 1);
  return d.toLocaleDateString("en-US", { month: "short" });
}

/** The month dropdown's choice, short: "Dec", or "Full year". */
function shortMonthLabel(selectedMonth: string): string {
  const m = Number(selectedMonth);
  if (!Number.isInteger(m) || m < 1 || m > 12) return "Full year";
  return new Date(2026, m - 1, 1).toLocaleDateString("en-US", { month: "short" });
}

function localToday(): string {
  return new Date().toLocaleDateString("en-CA");
}

async function fetchManualItems(url: string): Promise<ManualItem[]> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `Failed to fetch ${url}`);
  }
  const data = (await res.json()) as Array<Partial<ManualItem>>;
  return Array.isArray(data)
    ? data.map((item) => ({
        id: String(item.id ?? ""),
        name: String(item.name ?? ""),
        value: Number(item.value ?? 0),
        category: String(item.category ?? ""),
        acquisition_date:
          typeof item.acquisition_date === "string"
            ? item.acquisition_date
            : typeof (item as { acquisitionDate?: unknown }).acquisitionDate === "string"
              ? String((item as { acquisitionDate?: unknown }).acquisitionDate)
              : null,
        details:
          item.details && typeof item.details === "object" && !Array.isArray(item.details)
            ? (item.details as Record<string, unknown>)
            : {},
        updated_at: item.updated_at ? String(item.updated_at) : undefined,
      }))
    : [];
}

export default function NetWorthPage() {
  const { selectedMonth } = useMonth();
  const { triggerRefresh } = useRefresh();
  const { allRows, allTransfers, loading: expensesLoading, error: expensesError } = useExpensesData();
  const { activeAccounts, labelFor } = useAccounts();
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;

  const [assets, setAssets] = useState<ManualItem[]>([]);
  const [liabilities, setLiabilities] = useState<ManualItem[]>([]);
  const [tableError, setTableError] = useState<string | null>(null);
  const [tableLoaded, setTableLoaded] = useState(false);

  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [manualFormMode, setManualFormMode] = useState<"create" | "edit">("create");
  const [manualFormTab, setManualFormTab] = useState<"assets" | "liabilities">("assets");
  const [manualForm, setManualForm] = useState<ManualFormState>({
    name: "",
    value: "",
    category: ASSET_CATEGORIES[0],
    acquisitionDate: "",
    details: {},
  });
  const [savingRow, setSavingRow] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [accountAnchors, setAccountAnchors] = useState<AccountAnchor[]>([]);
  const [statementInputs, setStatementInputs] = useState<StatementBalanceInputs | null>(null);
  const [balancesLoaded, setBalancesLoaded] = useState(false);
  // Brokerage accounts a bank connection feeds (/api/investments). Null until
  // loaded, and stays null before migration 014 or on any failure: the
  // section is then simply absent.
  const [investments, setInvestments] = useState<InvestmentsData | null>(null);
  const [investmentsLoaded, setInvestmentsLoaded] = useState(false);

  // Net Worth Over Time (/api/net-worth/history). The last one is kept per
  // user and drawn while a fresh one loads — read after mount, since the
  // server render has no cache and the two must match.
  const [history, setHistory] = useState<NetWorthHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const tableReqRef = useRef(0);
  const anchorsReqRef = useRef(0);
  const investmentsReqRef = useRef(0);
  const historyReqRef = useRef(0);

  const filteredRows = useMemo(
    () => allRows.filter((row) => rowMatchesMonth(row, selectedMonth)),
    [allRows, selectedMonth]
  );
  const filteredTransfers = useMemo(
    () => allTransfers.filter((row) => transferMatchesMonth(row, selectedMonth)),
    [allTransfers, selectedMonth]
  );
  const cashFlow = useMemo(() => summarizeCashFlow(filteredRows, filteredTransfers), [filteredRows, filteredTransfers]);

  const sheetsHistoryByMonth = useMemo<Record<string, number>>(() => {
    const incomeByMonth: Record<string, number> = {};
    const expensesByMonth: Record<string, number> = {};
    allRows.forEach((row) => {
      const key = parseMonthFromRow(row);
      if (!key) return;
      const amount = Number(row.amount || 0);
      if (!Number.isFinite(amount)) return;

      if (row.expenseType.trim().toLowerCase() === "income") {
        incomeByMonth[key] = (incomeByMonth[key] ?? 0) + amount;
      } else {
        expensesByMonth[key] = (expensesByMonth[key] ?? 0) + amount;
      }
    });
    const out: Record<string, number> = {};
    Object.keys({ ...incomeByMonth, ...expensesByMonth }).forEach((key) => {
      out[key] = (incomeByMonth[key] ?? 0) - (expensesByMonth[key] ?? 0);
    });
    return out;
  }, [allRows]);

  const trendData = useMemo<GrowthPoint[]>(() => {
    const defaultKeys = lastSixMonthKeys();
    const dynamicKeys = Object.keys(sheetsHistoryByMonth);
    const keys = [...new Set([...defaultKeys, ...dynamicKeys])]
      .sort((a, b) => a.localeCompare(b))
      .slice(-12);
    return keys.map((key) => ({
      month: key,
      label: monthLabel(key),
      sheetsNetChange:
        sheetsHistoryByMonth[key] !== undefined ? Number(sheetsHistoryByMonth[key]) : null,
    }));
  }, [sheetsHistoryByMonth]);

  const accountBalances = useMemo(
    () =>
      computeAccountBalances(allRows, allTransfers, accountAnchors, activeAccounts, statementInputs),
    [allRows, allTransfers, accountAnchors, activeAccounts, statementInputs]
  );

  // Every account, brokerage and manual item in its bucket (lib/netWorth/items.ts),
  // live prices folded in — the same function the daily snapshot runs, without them.
  const netWorthItems = useMemo(
    () =>
      buildNetWorthItems({
        accounts: activeAccounts,
        balances: accountBalances,
        bankBalances: statementInputs?.bankBalances,
        statements: statementInputs?.statements,
        investments: investments?.accounts.map((a) => ({
          accountId: a.accountId,
          name: a.name,
          institution: a.institution,
          value: a.value,
          baseValue: a.baseValue,
          valueAsOf: a.valueAsOf,
          live: a.live,
          linkedAccountId: a.linkedAccountId,
        })),
        manualAssets: assets.map((m) => ({ ...m, updatedAt: m.updated_at ?? null })),
        manualLiabilities: liabilities.map((m) => ({ ...m, updatedAt: m.updated_at ?? null })),
      }),
    [activeAccounts, accountBalances, statementInputs, investments, assets, liabilities]
  );
  const totals = useMemo(() => summarizeNetWorth(netWorthItems), [netWorthItems]);
  const ready = !expensesLoading && balancesLoaded && tableLoaded && investmentsLoaded;

  // The chart's today is what this page shows (live prices included).
  const liveHistory = useMemo(
    () => (history && ready ? withLiveToday(history, netWorthItems, totals) : history),
    [history, ready, netWorthItems, totals]
  );
  const today = liveHistory?.today ?? localToday();
  const changes = useMemo(() => {
    if (!liveHistory || !ready) return { ytd: null, mom: null, assetsMom: null, liabilitiesMom: null };
    const { dates, totals: t } = liveHistory;
    const assetsSeries = dates.map((_, i) => t.cash[i] + t.investments[i] + t.physical[i]);
    return {
      ytd: changeSince(dates, t.netWorth, ytdBaseline(today), totals.netWorth),
      mom: changeSince(dates, t.netWorth, momBaseline(today), totals.netWorth),
      assetsMom: changeSince(dates, assetsSeries, momBaseline(today), totals.assets),
      liabilitiesMom: changeSince(dates, t.liabilities, momBaseline(today), totals.liabilities),
    };
  }, [liveHistory, ready, today, totals]);

  const loadInvestments = useCallback(async () => {
    const reqId = ++investmentsReqRef.current;
    try {
      // live=1: stocks and ETFs at live prices (lib/quotes/), from a cache
      // the household shares, so asking every minute costs Alpaca nothing extra.
      const res = await fetch("/api/investments?live=1", { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      if (reqId !== investmentsReqRef.current) return;
      setInvestments(data?.available ? (data as InvestmentsData) : null);
    } catch (err) {
      if (reqId !== investmentsReqRef.current) return;
      console.error("Failed to load investments:", err);
      setInvestments(null);
    } finally {
      if (reqId === investmentsReqRef.current) setInvestmentsLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadInvestments();
  }, [loadInvestments]);

  // Live prices: every minute while the market is open — or pre-market or
  // after-hours trading is going on — and this page is in view; at once on
  // coming back into view. Nothing while hidden or quiet.
  const marketOpen = investments?.live?.market?.open === true;
  const trading = marketOpen || !!investments?.live?.market?.extended;
  const nextOpen = investments?.live?.market && !marketOpen ? investments.live.market.nextOpen : null;
  useEffect(() => {
    if (!trading) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void loadInvestments();
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [trading, loadInvestments]);
  // Left open before the bell: start when the market opens.
  useEffect(() => {
    if (!nextOpen) return;
    const wait = Date.parse(nextOpen) - Date.now() + 30_000;
    if (!Number.isFinite(wait) || wait <= 0 || wait > 12 * 3_600_000) return;
    const timer = window.setTimeout(() => void loadInvestments(), wait);
    return () => window.clearTimeout(timer);
  }, [nextOpen, loadInvestments]);

  const loadManualTables = useCallback(async () => {
    const reqId = ++tableReqRef.current;
    setTableError(null);
    try {
      const [assetData, liabilityData] = await Promise.all([
        fetchManualItems("/api/assets"),
        fetchManualItems("/api/liabilities"),
      ]);
      if (reqId !== tableReqRef.current) return;
      setAssets(assetData);
      setLiabilities(liabilityData);
    } catch (err) {
      if (reqId !== tableReqRef.current) return;
      setTableError(err instanceof Error ? err.message : "Failed to load assets/liabilities");
    } finally {
      if (reqId === tableReqRef.current) setTableLoaded(true);
    }
  }, []);

  const loadAccountAnchors = useCallback(async () => {
    const reqId = ++anchorsReqRef.current;
    // Statement summaries ride with anchors: both feed computeAccountBalances.
    // On failure balances fall back to logged entries alone.
    const statementsPromise = getStatementBalanceInputs().catch((err) => {
      console.error("Failed to load statement balances:", err);
      return null;
    });
    try {
      const anchors = await getAccountAnchors();
      if (reqId !== anchorsReqRef.current) return;
      setAccountAnchors(anchors);
    } catch (err) {
      if (reqId !== anchorsReqRef.current) return;
      console.error("Failed to load account anchors:", err);
      setAccountAnchors([]);
    }
    const statements = await statementsPromise;
    if (reqId !== anchorsReqRef.current) return;
    setStatementInputs(statements);
    setBalancesLoaded(true);
  }, []);

  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await fetch("/api/net-worth/history", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (reqId !== historyReqRef.current) return;
      if (!res.ok || !data || !Array.isArray(data.dates)) {
        throw new Error((data && data.error) || "Failed to load net worth history");
      }
      setHistory(data as NetWorthHistory);
      writeScopedCache(CACHE_KEYS.netWorthHistory, userId, data);
    } catch (err) {
      if (reqId !== historyReqRef.current) return;
      setHistoryError(err instanceof Error ? err.message : "Failed to load net worth history");
    } finally {
      if (reqId === historyReqRef.current) setHistoryLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    loadManualTables();
  }, [loadManualTables]);

  useEffect(() => {
    loadAccountAnchors();
  }, [loadAccountAnchors]);

  useEffect(() => {
    const cached = readScopedCache<NetWorthHistory>(CACHE_KEYS.netWorthHistory, userId);
    if (cached && Array.isArray(cached.dates)) setHistory((current) => current ?? cached);
  }, [userId]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    setTableError(null);
    triggerRefresh();
    try {
      await Promise.all([loadManualTables(), loadAccountAnchors(), loadInvestments(), loadHistory()]);
    } finally {
      setIsRefreshing(false);
    }
  }, [triggerRefresh, loadManualTables, loadAccountAnchors, loadInvestments, loadHistory]);

  const resetManualForm = useCallback((tab: "assets" | "liabilities") => {
    setManualForm({
      name: "",
      value: "",
      category: tab === "assets" ? ASSET_CATEGORIES[0] : LIABILITY_CATEGORIES[0],
      acquisitionDate: "",
      details: {},
    });
  }, []);

  const openCreateModal = (tab: "assets" | "liabilities") => {
    setManualFormMode("create");
    setManualFormTab(tab);
    setTableError(null);
    resetManualForm(tab);
    setManualModalOpen(true);
  };

  const openEditModal = (item: ManualItem, tab: "assets" | "liabilities") => {
    setManualFormMode("edit");
    setManualFormTab(tab);
    setTableError(null);
    const details = item.details && typeof item.details === "object" ? item.details : {};
    const detailStrings: Record<string, string> = {};
    Object.entries(details).forEach(([key, value]) => {
      detailStrings[key] = value == null ? "" : String(value);
    });
    setManualForm({
      id: item.id,
      name: item.name,
      value: String(item.value),
      category: item.category,
      acquisitionDate: item.acquisition_date ?? "",
      details: detailStrings,
    });
    setManualModalOpen(true);
  };

  const openEditById = (manualId: string, tab: "assets" | "liabilities") => {
    const item = (tab === "assets" ? assets : liabilities).find((m) => m.id === manualId);
    if (item) openEditModal(item, tab);
  };

  const setDetailField = (key: string, value: string) => {
    setManualForm((prev) => ({
      ...prev,
      details: {
        ...prev.details,
        [key]: value,
      },
    }));
  };

  const saveManualForm = async () => {
    const parsedValue = Number(manualForm.value);
    if (!manualForm.name.trim() || !manualForm.category.trim() || !Number.isFinite(parsedValue)) {
      setTableError("Please provide valid name, category, and numeric value.");
      return;
    }
    const apiPath = manualFormTab === "assets" ? "/api/assets" : "/api/liabilities";
    setSavingRow(`${manualFormTab}:${manualForm.id ?? "new"}`);
    setTableError(null);
    try {
      const details: Record<string, unknown> = {};
      Object.entries(manualForm.details).forEach(([key, value]) => {
        const trimmed = String(value ?? "").trim();
        if (trimmed.length > 0) details[key] = trimmed;
      });
      const res = await fetch(apiPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: manualForm.id,
          name: manualForm.name.trim(),
          value: parsedValue,
          category: manualForm.category.trim(),
          acquisitionDate: manualForm.acquisitionDate.trim() || null,
          details,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to save ${manualFormTab}`);
      }
      setManualModalOpen(false);
      // History too: an acquisition date moves where the item starts counting.
      await Promise.all([loadManualTables(), loadHistory()]);
    } catch (err) {
      setTableError(err instanceof Error ? err.message : `Failed to save ${manualFormTab}`);
    } finally {
      setSavingRow(null);
    }
  };

  const deleteManualItem = async () => {
    const id = manualForm.id;
    if (!id) return;
    const noun = manualFormTab === "assets" ? "asset" : "liability";
    if (!window.confirm(`Delete "${manualForm.name.trim() || `this ${noun}`}"? It leaves your net worth from today on.`)) return;
    const apiPath = manualFormTab === "assets" ? "/api/assets" : "/api/liabilities";
    setSavingRow(`delete:${id}`);
    setTableError(null);
    try {
      const res = await fetch(`${apiPath}?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      // Already gone (another tab, the other person in the household): the same outcome.
      if (!res.ok && res.status !== 404) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to delete ${noun}`);
      }
      setManualModalOpen(false);
      await Promise.all([loadManualTables(), loadHistory()]);
    } catch (err) {
      setTableError(err instanceof Error ? err.message : `Failed to delete ${noun}`);
    } finally {
      setSavingRow(null);
    }
  };

  const isAssetForm = manualFormTab === "assets";
  const categoryLower = manualForm.category.trim().toLowerCase();
  const isVehicleAsset = isAssetForm && categoryLower === "vehicle";
  const isRealEstateAsset = isAssetForm && categoryLower === "real estate";
  const isPersonalAsset = isAssetForm && categoryLower === "personal";
  const isCreditCardLiability = !isAssetForm && categoryLower === "credit card";
  const isLoanLiability = !isAssetForm && categoryLower === "loan";
  const isMortgageLiability = !isAssetForm && categoryLower === "mortgage";

  return (
    <DashboardLayout>
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h1 className="text-2xl font-semibold text-white">Net Worth</h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="px-3 py-2 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 hover:text-white hover:bg-[#2d2d2d] disabled:opacity-60"
            >
              {isRefreshing ? "Refreshing..." : "Refresh"}
            </button>
            <MonthDropdown />
          </div>
        </div>

        {(tableError || expensesError) && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 px-4 py-2 text-sm">
            {tableError ?? expensesError}
          </div>
        )}

        {/* On a phone (one column): hero, chart, tiles. From xl: the hero and
            tiles on the left, the chart beside them spanning both. */}
        <div className="grid gap-4 xl:grid-cols-2">
          <div className="min-w-0 xl:col-start-1 xl:row-start-1">
            <NetWorthHero totals={totals} ytd={changes.ytd} mom={changes.mom} ready={ready} />
          </div>
          <div className="min-w-0 xl:col-start-2 xl:row-start-1 xl:row-span-2">
            <NetWorthChart
              history={liveHistory}
              items={netWorthItems}
              loading={historyLoading}
              error={historyError}
            />
          </div>
          <div className="min-w-0 xl:col-start-1 xl:row-start-2">
            <NetWorthTiles
              totals={totals}
              assetsMom={changes.assetsMom}
              liabilitiesMom={changes.liabilitiesMom}
              cashFlow={cashFlow}
              monthLabel={shortMonthLabel(selectedMonth)}
              ready={ready}
            />
          </div>
        </div>

        <AccountBalanceCards
          items={netWorthItems}
          ready={ready}
          onAdd={openCreateModal}
          onEdit={openEditById}
        />

        <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
          <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark">
            <h2 className="text-white font-semibold">Monthly Net Change</h2>
          </div>
          <div className="p-4 h-[320px]">
            {trendData.length === 0 ? (
              <p className="text-sm text-gray-400">No historical trend data available yet.</p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trendData} margin={{ top: 6, right: 6, bottom: 6, left: 2 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
                  <XAxis dataKey="label" stroke="#9ca3af" tick={{ fill: "#9ca3af", fontSize: 11 }} />
                  <YAxis
                    stroke="#9ca3af"
                    tick={{ fill: "#9ca3af", fontSize: 11 }}
                    tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                  />
                  <Tooltip
                    formatter={(value: number) => [fmtCurrency(Number(value)), "Net change"]}
                    contentStyle={{
                      backgroundColor: "#2F2F2F",
                      border: "1px solid #474747",
                      borderRadius: "8px",
                      color: "#e5e7eb",
                    }}
                  />
                  <Line
                    type="monotone"
                    dataKey="sheetsNetChange"
                    stroke={PIE_COLORS[0]}
                    strokeWidth={2.5}
                    connectNulls
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
            <p className="text-xs text-gray-400 mt-2">
              Income minus expenses, per month.
            </p>
          </div>
        </div>

        {investments && <InvestmentsSection data={investments} labelFor={labelFor} />}

        {manualModalOpen && (
          <div
            className="fixed inset-0 z-50 bg-black/50 p-4 flex items-center justify-center"
            {...backdropDismissProps(() => setManualModalOpen(false))}
          >
            <div
              className="w-full max-w-2xl rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={handleModalEnterKey}
            >
              <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
                <h3 className="text-white font-semibold">
                  {manualFormMode === "create" ? "Add" : "Edit"} {manualFormTab === "assets" ? "Asset" : "Liability"}
                </h3>
                <button
                  type="button"
                  onClick={() => setManualModalOpen(false)}
                  className="px-2 py-1 rounded-md text-gray-300 hover:text-white hover:bg-[#2f2f2f]"
                >
                  Close
                </button>
              </div>
              <div className="p-4 grid gap-3 md:grid-cols-2">
                <label className="text-sm text-gray-300">
                  Name
                  <input
                    value={manualForm.name}
                    onChange={(e) => setManualForm((prev) => ({ ...prev, name: e.target.value }))}
                    className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                    placeholder={manualFormTab === "assets" ? "Primary Residence, Toyota Camry..." : "Chase Freedom, Mortgage..."}
                  />
                </label>
                <label className="text-sm text-gray-300">
                  Category
                  <select
                    value={manualForm.category}
                    onChange={(e) => setManualForm((prev) => ({ ...prev, category: e.target.value }))}
                    className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                  >
                    {(manualFormTab === "assets" ? ASSET_CATEGORIES : LIABILITY_CATEGORIES).map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm text-gray-300">
                  Current Value
                  <input
                    value={manualForm.value}
                    onChange={(e) => setManualForm((prev) => ({ ...prev, value: e.target.value }))}
                    className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white text-right"
                    placeholder="0.00"
                  />
                </label>
                <div className="text-sm text-gray-300">
                  <label htmlFor="manual-acquisition-date">Acquisition Date</label>
                  <DateField
                    id="manual-acquisition-date"
                    value={manualForm.acquisitionDate}
                    onChange={(acquisitionDate) =>
                      setManualForm((prev) => ({ ...prev, acquisitionDate }))
                    }
                    size="sm"
                    className="mt-1"
                    aria-label="Acquisition date"
                  />
                </div>

                {isVehicleAsset && (
                  <>
                    <label className="text-sm text-gray-300">
                      Year
                      <input
                        value={manualForm.details.year ?? ""}
                        onChange={(e) => setDetailField("year", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Model
                      <input
                        value={manualForm.details.model ?? ""}
                        onChange={(e) => setDetailField("model", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Current Miles
                      <input
                        value={manualForm.details.currentMiles ?? ""}
                        onChange={(e) => setDetailField("currentMiles", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Debt Financed?
                      <select
                        value={manualForm.details.debtFinanced ?? ""}
                        onChange={(e) => setDetailField("debtFinanced", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      >
                        <option value="">Select</option>
                        <option value="Yes">Yes</option>
                        <option value="No">No</option>
                      </select>
                    </label>
                    <label className="text-sm text-gray-300 md:col-span-2">
                      Remaining Auto Loan Balance
                      <input
                        value={manualForm.details.loanBalance ?? ""}
                        onChange={(e) => setDetailField("loanBalance", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                  </>
                )}

                {isRealEstateAsset && (
                  <>
                    <label className="text-sm text-gray-300">
                      Property Type
                      <input
                        value={manualForm.details.propertyType ?? ""}
                        onChange={(e) => setDetailField("propertyType", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Address
                      <input
                        value={manualForm.details.address ?? ""}
                        onChange={(e) => setDetailField("address", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Sq Ft
                      <input
                        value={manualForm.details.squareFeet ?? ""}
                        onChange={(e) => setDetailField("squareFeet", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Mortgage Financed?
                      <select
                        value={manualForm.details.mortgageFinanced ?? ""}
                        onChange={(e) => setDetailField("mortgageFinanced", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      >
                        <option value="">Select</option>
                        <option value="Yes">Yes</option>
                        <option value="No">No</option>
                      </select>
                    </label>
                    <label className="text-sm text-gray-300 md:col-span-2">
                      Remaining Mortgage Balance
                      <input
                        value={manualForm.details.mortgageBalance ?? ""}
                        onChange={(e) => setDetailField("mortgageBalance", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                  </>
                )}

                {isPersonalAsset && (
                  <label className="text-sm text-gray-300 md:col-span-2">
                    Notes / Description
                    <input
                      value={manualForm.details.notes ?? ""}
                      onChange={(e) => setDetailField("notes", e.target.value)}
                      className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                    />
                  </label>
                )}

                {!isAssetForm && (
                  <>
                    <label className="text-sm text-gray-300">
                      Lender / Issuer
                      <input
                        value={manualForm.details.lender ?? ""}
                        onChange={(e) => setDetailField("lender", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Interest Rate (%)
                      <input
                        value={manualForm.details.interestRate ?? ""}
                        onChange={(e) => setDetailField("interestRate", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Minimum Payment
                      <input
                        value={manualForm.details.minimumPayment ?? ""}
                        onChange={(e) => setDetailField("minimumPayment", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                  </>
                )}

                {isCreditCardLiability && (
                  <>
                    <label className="text-sm text-gray-300">
                      Last 4 Digits
                      <input
                        value={manualForm.details.last4 ?? ""}
                        onChange={(e) => setDetailField("last4", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Credit Limit
                      <input
                        value={manualForm.details.creditLimit ?? ""}
                        onChange={(e) => setDetailField("creditLimit", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                  </>
                )}

                {isLoanLiability && (
                  <>
                    <label className="text-sm text-gray-300">
                      Loan Type
                      <input
                        value={manualForm.details.loanType ?? ""}
                        onChange={(e) => setDetailField("loanType", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                    <label className="text-sm text-gray-300">
                      Term (months)
                      <input
                        value={manualForm.details.termMonths ?? ""}
                        onChange={(e) => setDetailField("termMonths", e.target.value)}
                        className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                      />
                    </label>
                  </>
                )}

                {isMortgageLiability && (
                  <label className="text-sm text-gray-300 md:col-span-2">
                    Property Address
                    <input
                      value={manualForm.details.propertyAddress ?? ""}
                      onChange={(e) => setDetailField("propertyAddress", e.target.value)}
                      className="mt-1 w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1 text-white"
                    />
                  </label>
                )}
              </div>
              {tableError && (
                <p className="px-4 pb-2 text-sm text-red-400">{tableError}</p>
              )}
              <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2 bg-[#252525]">
                {manualFormMode === "edit" && manualForm.id && (
                  <button
                    type="button"
                    onClick={deleteManualItem}
                    disabled={Boolean(savingRow)}
                    className="mr-auto px-3 py-1.5 rounded-md text-[#FF5C5C] hover:bg-[#FF5C5C]/10 disabled:opacity-50"
                  >
                    {savingRow === `delete:${manualForm.id}` ? "Deleting..." : "Delete"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setManualModalOpen(false)}
                  className="px-3 py-1.5 rounded-md bg-[#3a3a3a] text-gray-200"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveManualForm}
                  data-modal-submit
                  disabled={Boolean(savingRow)}
                  className="px-3 py-1.5 rounded-md bg-[#50C878] text-black disabled:opacity-50"
                >
                  {savingRow ? "Saving..." : "Save"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
