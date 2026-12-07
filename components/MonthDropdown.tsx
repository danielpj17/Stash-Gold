"use client";

import { Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { stepMonth, useMonth } from "@/contexts/MonthContext";
import { MONTH_OPTIONS } from "@/contexts/MonthContext";
import GlassDropdown from "@/components/GlassDropdown";

const ARROW =
  "flex w-8 sm:w-9 shrink-0 items-center justify-center rounded-lg bg-charcoal/95 border border-charcoal-dark " +
  "text-gray-300 hover:text-white hover:border-[#50C878]/40 transition-colors " +
  "disabled:opacity-35 disabled:pointer-events-none";

/**
 * The shared month picker: ‹ › step a month (January–December, as the Cash
 * Flow tile's stepper does) and the dropdown jumps anywhere, Full Year too.
 */
export default function MonthDropdown() {
  const { selectedMonth, setSelectedMonth } = useMonth();

  return (
    <div className="flex items-stretch gap-1 min-w-0">
      <button
        type="button"
        onClick={() => setSelectedMonth(stepMonth(selectedMonth, -1))}
        disabled={selectedMonth === "1"}
        aria-label="Previous month"
        title="Previous month"
        className={ARROW}
      >
        <ChevronLeft className="w-4 h-4" />
      </button>
      <GlassDropdown
        value={selectedMonth}
        onChange={setSelectedMonth}
        options={MONTH_OPTIONS}
        // A phone's button reads "Dec 2026"; its list still says "December 2026".
        className="min-w-0 sm:min-w-[200px]"
        panelMinWidth={176}
        aria-label="Select month"
        leadingIcon={<Calendar className="hidden sm:block w-4 h-4 text-[#50C878] shrink-0" />}
      />
      <button
        type="button"
        onClick={() => setSelectedMonth(stepMonth(selectedMonth, 1))}
        disabled={selectedMonth === "12"}
        aria-label="Next month"
        title="Next month"
        className={ARROW}
      >
        <ChevronRight className="w-4 h-4" />
      </button>
    </div>
  );
}
