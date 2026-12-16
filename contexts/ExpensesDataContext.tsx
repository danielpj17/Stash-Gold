"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import { useSession } from "next-auth/react";
import { useRefresh } from "@/contexts/RefreshContext";
import { CACHE_KEYS, readScopedCache, writeScopedCache } from "@/lib/clientCache";
import { getExpenses, getTransfers } from "@/services/transactionsApi";
import type { SheetRow, TransferRow } from "@/services/transactionsApi";
import { firstMonthOf } from "@/lib/period";

type ExpensesDataContextType = {
  allRows: SheetRow[];
  allTransfers: TransferRow[];
  /** The month of the earliest transaction ("2026-03"), or null with none. */
  firstMonth: string | null;
  loading: boolean;
  error: string | null;
};

const ExpensesDataContext = createContext<ExpensesDataContextType | null>(null);

type CachedData = {
  allRows: SheetRow[];
  allTransfers: TransferRow[];
};

/**
 * Fetches every year's expenses and transfers once (no month filter) and keeps them in memory.
 * Pages filter by selectedMonth client-side for instant month/page switching.
 * On return visits, renders immediately from localStorage while revalidating in the background.
 *
 * The cache is keyed by user id. The root layout seeds SessionProvider from the
 * server, so the id is known on the very first render — no empty flash while
 * the session resolves.
 *
 * The cache is read in a layout effect, not in the useState initializers. The
 * server can't see localStorage, so it renders the empty/loading state; reading
 * the cache during the browser's first render made that render differ from the
 * server's HTML (a hydration mismatch, which makes React throw the server HTML
 * away and redraw). A layout effect runs after hydration but before the browser
 * paints, so the cached rows still appear on the first frame React draws.
 */
export function ExpensesDataProvider({ children }: { children: ReactNode }) {
  const { refreshKey } = useRefresh();
  const { data: session, status } = useSession();
  const userId = session?.user?.id ?? null;

  const [allRows, setAllRows] = useState<SheetRow[]>([]);
  const [allTransfers, setAllTransfers] = useState<TransferRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Show this user's cached data before the first paint, and swap it in if the
  // signed-in user changes without a full reload; drop the previous user's
  // rows immediately either way.
  useLayoutEffect(() => {
    const cached = readScopedCache<CachedData>(CACHE_KEYS.expenses, userId);
    setAllRows(cached?.allRows ?? []);
    setAllTransfers(cached?.allTransfers ?? []);
    if (cached) setLoading(false);
  }, [userId]);

  useEffect(() => {
    if (status !== "authenticated" || !userId) {
      // Signed out (or still resolving): nothing to fetch, and "no session" is
      // not the same as "no data" — don't report an error for it.
      setLoading(status === "loading");
      return;
    }

    let cancelled = false;
    setError(null);

    Promise.all([getExpenses(), getTransfers()])
      .then(([rows, transfers]) => {
        if (!cancelled) {
          setAllRows(rows);
          setAllTransfers(transfers);
          writeScopedCache(CACHE_KEYS.expenses, userId, { allRows: rows, allTransfers: transfers });
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey, status, userId]);

  const firstMonth = useMemo(() => firstMonthOf(allRows, allTransfers), [allRows, allTransfers]);

  return (
    <ExpensesDataContext.Provider
      value={{ allRows, allTransfers, firstMonth, loading, error }}
    >
      {children}
    </ExpensesDataContext.Provider>
  );
}

export function useExpensesData() {
  const ctx = useContext(ExpensesDataContext);
  if (!ctx) throw new Error("useExpensesData must be used within ExpensesDataProvider");
  return ctx;
}
