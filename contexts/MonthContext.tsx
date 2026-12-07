"use client";

import { createContext, useContext, useState, useCallback, ReactNode } from "react";

export const MONTH_OPTIONS = [
  ...["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].map(
    (m, i) => ({ value: `${i + 1}`, label: `${m} 2026`, shortLabel: `${m.slice(0, 3)} 2026` })
  ),
  { value: "full", label: "Full Year 2026", shortLabel: "Full Year" },
];

/**
 * The month one step back or forward, January–December. From Full Year, back
 * is December and forward is January.
 */
export function stepMonth(selectedMonth: string, delta: -1 | 1): string {
  const m = Number(selectedMonth);
  if (!Number.isInteger(m) || m < 1 || m > 12) return delta < 0 ? "12" : "1";
  return String(Math.min(12, Math.max(1, m + delta)));
}

type MonthContextType = {
  selectedMonth: string;
  setSelectedMonth: (value: string) => void;
  selectedLabel: string;
};

const MonthContext = createContext<MonthContextType | null>(null);

function getCurrentMonthValue(): string {
  return String(new Date().getMonth() + 1);
}

export function MonthProvider({ children }: { children: ReactNode }) {
  const [selectedMonth, setSelectedMonth] = useState(getCurrentMonthValue);
  const selectedLabel = MONTH_OPTIONS.find((o) => o.value === selectedMonth)?.label ?? "Full Year 2026";

  return (
    <MonthContext.Provider value={{ selectedMonth, setSelectedMonth, selectedLabel }}>
      {children}
    </MonthContext.Provider>
  );
}

export function useMonth() {
  const ctx = useContext(MonthContext);
  if (!ctx) throw new Error("useMonth must be used within MonthProvider");
  return ctx;
}
