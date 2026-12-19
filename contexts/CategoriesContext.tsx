"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useSession } from "next-auth/react";
import { useRefresh } from "@/contexts/RefreshContext";
import { CACHE_KEYS, readScopedCache, writeScopedCache } from "@/lib/clientCache";
import {
  INCOME,
  UNKNOWN_CATEGORY_COLOR,
  activeCategories,
  cashFlowRoles,
  categoryColorMap,
  emailCategoryConfig,
  type BudgetCategory,
  type CashFlowRole,
} from "@/lib/categories";

/**
 * The household's budget categories (migration 021, lib/categories.ts), for
 * every page: pickers, the budget table and ring, Categorize, Rules,
 * Reconcile, Net Worth's cash flow.
 *
 * Cached per user (lib/clientCache.ts) and read in a layout effect, so a
 * return visit shows them on the first frame without a hydration mismatch.
 */
type CategoriesContextType = {
  /** Everything, archived included, in the household's order. */
  categories: BudgetCategory[];
  /** What pickers offer and new entries may use. */
  active: BudgetCategory[];
  /** Active names, in order. */
  names: string[];
  /** Active names plus Income: the Expense Type picker. */
  typeOptions: string[];
  colorFor: (name: string) => string;
  roles: Record<string, CashFlowRole>;
  emailConfig: { tipCategories: string[]; gasCategories: string[] };
  /** False until migration 021 runs (the 16 built-ins, read-only). */
  editable: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Replace local state with a route's answer, without a round trip. */
  setState: (state: { categories: BudgetCategory[]; editable: boolean }) => void;
};

type CachedState = { categories: BudgetCategory[]; editable: boolean };

const CategoriesContext = createContext<CategoriesContextType | null>(null);

export function CategoriesProvider({ children }: { children: ReactNode }) {
  const { data: session, status } = useSession();
  const userId = session?.user?.id ?? null;
  const { refreshKey } = useRefresh();
  const [state, setLocal] = useState<CachedState>({ categories: [], editable: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // This user's cached list before the first paint; drop the previous user's.
  useLayoutEffect(() => {
    const cached = readScopedCache<CachedState>(CACHE_KEYS.categories, userId);
    setLocal(cached && Array.isArray(cached.categories) ? cached : { categories: [], editable: false });
  }, [userId]);

  const setState = useCallback(
    (next: CachedState) => {
      setLocal(next);
      writeScopedCache(CACHE_KEYS.categories, userId, next);
    },
    [userId],
  );

  const refresh = useCallback(async () => {
    if (status !== "authenticated") return;
    try {
      const res = await fetch("/api/categories", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as CachedState | { error?: string } | null;
      if (!res.ok || !data || !("categories" in data)) {
        throw new Error((data as { error?: string } | null)?.error ?? `Failed to load categories (${res.status})`);
      }
      setState({ categories: data.categories, editable: Boolean(data.editable) });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load categories");
    } finally {
      setLoading(false);
    }
  }, [status, setState]);

  useEffect(() => {
    if (status === "loading") return;
    if (status !== "authenticated") {
      setLocal({ categories: [], editable: false });
      setLoading(false);
      return;
    }
    void refresh();
  }, [status, refreshKey, refresh]);

  const value = useMemo<CategoriesContextType>(() => {
    const active = activeCategories(state.categories);
    const names = active.map((c) => c.name);
    const colors = categoryColorMap(state.categories);
    return {
      categories: state.categories,
      active,
      names,
      typeOptions: [...names, INCOME],
      colorFor: (name: string) => colors[name] ?? UNKNOWN_CATEGORY_COLOR,
      roles: cashFlowRoles(state.categories),
      emailConfig: emailCategoryConfig(state.categories),
      editable: state.editable,
      loading,
      error,
      refresh,
      setState,
    };
  }, [state, loading, error, refresh, setState]);

  return <CategoriesContext.Provider value={value}>{children}</CategoriesContext.Provider>;
}

export function useCategories() {
  const ctx = useContext(CategoriesContext);
  if (!ctx) throw new Error("useCategories must be used within CategoriesProvider");
  return ctx;
}
