"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { currentMonth } from "@/lib/period";

type MonthContextType = {
  /** A month ("2027-01") or a Full Year ("2027"). See lib/period.ts. */
  selectedMonth: string;
  setSelectedMonth: (value: string) => void;
  /** This month, by the device's clock. */
  thisMonth: string;
};

const MonthContext = createContext<MonthContextType | null>(null);

/**
 * Opens on the current month. `initialMonth` is the server's idea of it, used
 * for the first render so the HTML matches (the server runs on UTC, hours into
 * January on a Dec 31 evening); the device's clock takes over before the
 * first paint.
 *
 * A page left open keeps up too: coming back to it in a new month moves it on,
 * if it was showing what was then the current month. An installed app can sit
 * in the background for weeks, and returning to it is "opening" it.
 */
export function MonthProvider({ initialMonth, children }: { initialMonth: string; children: ReactNode }) {
  const [selectedMonth, setSelectedMonth] = useState(initialMonth);
  const [thisMonth, setThisMonth] = useState(initialMonth);
  const known = useRef(initialMonth);

  const catchUp = () => {
    const now = currentMonth();
    const before = known.current;
    if (now === before) return;
    known.current = now;
    setThisMonth(now);
    setSelectedMonth((selected) => (selected === before ? now : selected));
  };

  useLayoutEffect(catchUp, []);
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") catchUp();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, []);

  return (
    <MonthContext.Provider value={{ selectedMonth, setSelectedMonth, thisMonth }}>
      {children}
    </MonthContext.Provider>
  );
}

export function useMonth() {
  const ctx = useContext(MonthContext);
  if (!ctx) throw new Error("useMonth must be used within MonthProvider");
  return ctx;
}
