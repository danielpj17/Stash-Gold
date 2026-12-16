"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useMonth } from "@/contexts/MonthContext";
import { useExpensesData } from "@/contexts/ExpensesDataContext";
import {
  MONTHS_SHORT,
  monthOf,
  periodLabel,
  periodShortLabel,
  pickableRange,
  stepMonth,
  yearOf,
} from "@/lib/period";

const ARROW =
  "flex w-8 sm:w-9 shrink-0 items-center justify-center rounded-lg bg-charcoal/95 border border-charcoal-dark " +
  "text-gray-300 hover:text-white hover:border-[#50C878]/40 transition-colors " +
  "disabled:opacity-35 disabled:pointer-events-none";
const YEAR_ARROW =
  "p-2.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors " +
  "disabled:opacity-30 disabled:pointer-events-none";
const CHOICE = "rounded-lg py-2.5 text-sm transition-colors";
const CHOSEN = "bg-[#50C878]/15 text-[#50C878] font-medium";
const PANEL_WIDTH = 248;

/** The month before and after the selected one: null at the ends of what can be picked. */
export function useMonthSteps() {
  const { selectedMonth, setSelectedMonth, thisMonth } = useMonth();
  const { firstMonth } = useExpensesData();
  const { min, max } = pickableRange(firstMonth, thisMonth);
  const step = (delta: -1 | 1) => {
    const next = stepMonth(selectedMonth, delta);
    return next < min || next > max ? null : () => setSelectedMonth(next);
  };
  return { prev: step(-1), next: step(1), firstYear: yearOf(min), lastYear: yearOf(max) };
}

/**
 * The shared month picker: ‹ › step a month, across New Year too (as the Cash
 * Flow tile's stepper does). The button opens one year at a time, its twelve
 * months and its Full Year, so any number of years fits a phone.
 */
export default function MonthDropdown() {
  const { selectedMonth, setSelectedMonth, thisMonth } = useMonth();
  const { prev, next, firstYear, lastYear } = useMonthSteps();
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(() => yearOf(selectedMonth));
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({});
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = buttonRef.current!.getBoundingClientRect();
      const width = Math.max(rect.width, PANEL_WIDTH);
      setPanelStyle({
        position: "fixed",
        top: rect.bottom + 4,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        width,
        zIndex: 9999,
      });
    };
    place();
    window.addEventListener("scroll", place, { passive: true, capture: true });
    window.addEventListener("resize", place, { passive: true });
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!buttonRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggle = () => {
    // Opens on the selected year, not wherever it was last browsed to.
    if (!open) setYear(yearOf(selectedMonth));
    setOpen(!open);
  };
  const choose = (period: string) => {
    setSelectedMonth(period);
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div className="flex items-stretch gap-1 min-w-0">
      <button
        type="button"
        onClick={() => prev?.()}
        disabled={!prev}
        aria-label="Previous month"
        title="Previous month"
        className={ARROW}
      >
        <ChevronLeft className="w-4 h-4" />
      </button>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Select month, ${periodLabel(selectedMonth)}`}
        className="
          flex items-center gap-2 justify-between min-w-0 sm:min-w-[200px]
          px-2 min-[380px]:px-2.5 py-1.5 text-sm rounded-lg
          bg-charcoal/95 border border-charcoal-dark
          text-gray-200 text-left
          hover:border-[#50C878]/40 hover:text-white
          focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent
          transition-colors
        "
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          <Calendar className="hidden sm:block w-4 h-4 text-[#50C878] shrink-0" />
          {/* A phone's button reads "Dec 2026". */}
          <span className="truncate sm:hidden">{periodShortLabel(selectedMonth)}</span>
          <span className="truncate hidden sm:inline">{periodLabel(selectedMonth)}</span>
        </span>
        <ChevronDown
          // The smallest phones need its room for the year.
          className={`hidden min-[380px]:block w-4 h-4 shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>
      <button
        type="button"
        onClick={() => next?.()}
        disabled={!next}
        aria-label="Next month"
        title="Next month"
        className={ARROW}
      >
        <ChevronRight className="w-4 h-4" />
      </button>

      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Choose month"
          tabIndex={-1}
          style={panelStyle}
          className="
            rounded-2xl border border-white/10 bg-neutral-900/85 backdrop-blur-xl
            shadow-[0_16px_48px_rgba(0,0,0,0.55)] p-2.5 outline-none
          "
        >
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setYear(year - 1)}
              disabled={year <= firstYear}
              aria-label="Previous year"
              className={YEAR_ARROW}
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-sm font-medium text-white tabular-nums" aria-live="polite">{year}</span>
            <button
              type="button"
              onClick={() => setYear(year + 1)}
              disabled={year >= lastYear}
              aria-label="Next year"
              className={YEAR_ARROW}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1.5 mt-1">
            {MONTHS_SHORT.map((name, i) => {
              const month = monthOf(year, i + 1);
              const tone =
                month === selectedMonth
                  ? CHOSEN
                  : month === thisMonth
                    ? "text-[#50C878] ring-1 ring-inset ring-[#50C878]/40 hover:bg-[#50C878]/10"
                    : "text-white/85 hover:bg-white/10";
              return (
                <button
                  key={month}
                  type="button"
                  onClick={() => choose(month)}
                  aria-label={periodLabel(month)}
                  aria-pressed={month === selectedMonth}
                  className={`${CHOICE} ${tone}`}
                >
                  {name}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => choose(String(year))}
            aria-pressed={selectedMonth === String(year)}
            className={`${CHOICE} mt-1.5 w-full border-t border-white/10 ${
              selectedMonth === String(year) ? CHOSEN : "text-white/85 hover:bg-white/10"
            }`}
          >
            {periodLabel(String(year))}
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
