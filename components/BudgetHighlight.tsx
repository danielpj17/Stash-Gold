"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** Crossing the gap between two slices shouldn't flash the ring's middle back to the total. */
const LEAVE_DELAY_MS = 120;

type Highlight = {
  active: string | null;
  enter: (category: string) => void;
  leave: () => void;
};

const HighlightContext = createContext<Highlight>({ active: null, enter: () => {}, leave: () => {} });

export const useBudgetHighlight = () => useContext(HighlightContext);

/**
 * The one category highlighted across the Budget table and the Budget Usage
 * ring: hovering either lights both. It is the category's NAME, never its
 * position, which means a different category as soon as the month changes.
 *
 * It wraps the page's grid as `children`, so a hover redraws the rows and the
 * ring, not the page.
 */
export function BudgetHighlightProvider({ period, children }: { period: string; children: ReactNode }) {
  const [active, setActive] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const enter = useCallback(
    (category: string) => {
      cancel();
      setActive(category);
    },
    [cancel],
  );
  const leave = useCallback(() => {
    cancel();
    timer.current = setTimeout(() => setActive(null), LEAVE_DELAY_MS);
  }, [cancel]);

  useEffect(() => {
    cancel();
    setActive(null);
  }, [period, cancel]);
  useEffect(() => cancel, [cancel]);

  // A touch screen has no "leave": a tap anywhere that isn't a slice or a row
  // goes back to the total.
  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.(".budget-slice, [data-budget-row]")) return;
      setActive(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [active]);

  const value = useMemo(() => ({ active, enter, leave }), [active, enter, leave]);
  return <HighlightContext.Provider value={value}>{children}</HighlightContext.Provider>;
}

/** Hover props and lit state for a Budget table row. `linked` = it has a slice. */
export function useBudgetRow(category: string, linked: boolean) {
  const { active, enter, leave } = useBudgetHighlight();
  return {
    lit: linked && active === category,
    rowProps: linked
      ? { "data-budget-row": "", onMouseEnter: () => enter(category), onMouseLeave: leave }
      : {},
  };
}
