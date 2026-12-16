"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";

export type BudgetSlice = { category: string; value: number; color: string };

const UNSPENT = "__unspent__";
/** Crossing the gap between two slices shouldn't flash the middle back to the total. */
const LEAVE_DELAY_MS = 120;

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const whole = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/**
 * Budget Usage: the budget as a ring that fills up, what it adds up to in the
 * middle, and a table linked to it.
 *
 * One value drives the border (faded by `.budget-slice` in globals.css), the
 * middle and the linked row: the hovered category's NAME, never its position
 * in the list, which means a different category as soon as the month changes. It lives here, not in the page, so hovering redraws only
 * this card.
 */
function BudgetPie({
  slices,
  spent,
  budget,
  period,
}: {
  /** Every category, spent on or not (zeros go under "Show more"). */
  slices: BudgetSlice[];
  spent: number;
  budget: number;
  /** The month shown: changing it clears the highlight. */
  period: string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const enter = useCallback((category: string) => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setActive(category);
  }, []);
  const onSlice = (d: { category?: string }) => {
    if (d?.category && d.category !== UNSPENT) enter(d.category);
  };
  const leave = useCallback(() => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setActive(null), LEAVE_DELAY_MS);
  }, []);

  useEffect(() => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setActive(null);
  }, [period]);
  useEffect(
    () => () => {
      if (leaveTimer.current) clearTimeout(leaveTimer.current);
    },
    [],
  );

  // A touch screen has no "leave": a tap anywhere that isn't a slice or a row
  // goes back to the total.
  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as Element | null;
      if (el && rootRef.current?.contains(el) && el.closest(".budget-slice, [data-budget-row]")) return;
      setActive(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [active]);

  const sorted = useMemo(() => [...slices].sort((a, b) => b.value - a.value), [slices]);
  const used = useMemo(() => sorted.filter((s) => s.value > 0), [sorted]);
  const unused = sorted.length - used.length;
  const ring = useMemo(() => {
    const unspent = Math.max(budget - used.reduce((sum, s) => sum + s.value, 0), 0);
    return unspent > 0.004 ? [...used, { category: UNSPENT, value: unspent, color: "#363636" }] : used;
  }, [used, budget]);

  const pctOf = (value: number) => `${((value / budget) * 100).toFixed(1)}%`;
  const shown = active ? used.find((s) => s.category === active) : undefined;
  const overBy = Math.round(spent * 100) - Math.round(budget * 100);

  return (
    <div ref={rootRef}>
      <div className="relative h-60 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
            <Pie
              className="budget-pie"
              data={ring}
              dataKey="value"
              nameKey="category"
              cx="50%"
              cy="50%"
              innerRadius="68%"
              outerRadius="92%"
              paddingAngle={ring.length > 1 ? 1.5 : 0}
              cornerRadius={3}
              startAngle={90}
              endAngle={-270}
              rootTabIndex={-1}
              animationDuration={700}
              onMouseEnter={onSlice}
              // Move too: after a month change the mouse can already be inside.
              onMouseMove={onSlice}
              onMouseLeave={leave}
            >
              {ring.map((s) =>
                s.category === UNSPENT ? (
                  <Cell key={s.category} fill={s.color} stroke="none" className="pointer-events-none" />
                ) : (
                  <Cell
                    key={s.category}
                    fill={s.color}
                    className={`budget-slice ${shown?.category === s.category ? "is-active" : ""}`}
                  />
                ),
              )}
            </Pie>
          </PieChart>
        </ResponsiveContainer>

        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="w-[136px] text-center leading-tight">
            {shown ? (
              <>
                <p className="truncate text-sm text-gray-300">{shown.category}</p>
                <p className="mt-1 text-xl font-semibold text-white tabular-nums">{money(shown.value)}</p>
                <p className="mt-1 text-xs text-gray-400 tabular-nums">{pctOf(shown.value)} of budget</p>
              </>
            ) : (
              <>
                <p className="text-3xl font-semibold text-white tabular-nums">{pctOf(spent)}</p>
                <p className="mt-1.5 text-xs text-gray-400 tabular-nums">
                  {whole(spent)} of {whole(budget)}
                </p>
                {overBy > 0 && (
                  <p className="mt-1 text-xs text-[#D9A78B] tabular-nums">
                    {overBy < 100 ? money(overBy / 100) : whole(overBy / 100)} over
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className="mt-2 -mx-2">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-400 border-b border-charcoal-dark">
              <th className="pb-1.5 pr-2 pl-2">Category</th>
              <th className="pb-1.5 text-right pr-2">% of Budget</th>
            </tr>
          </thead>
          <tbody className="text-white">
            {(showAll ? sorted : used).map((s) => {
              const linked = s.value > 0;
              return (
                <tr
                  key={s.category}
                  data-budget-row={linked ? "" : undefined}
                  onMouseEnter={linked ? () => enter(s.category) : undefined}
                  onMouseLeave={linked ? leave : undefined}
                  onClick={linked ? () => enter(s.category) : undefined}
                  className={`border-b border-charcoal-dark/80 transition-colors ${
                    shown?.category === s.category ? "bg-[#3a3a3a]" : "odd:bg-[#2C2C2C]"
                  }`}
                >
                  <td className={`py-1.5 pr-2 pl-2 ${linked ? "text-gray-200" : "text-gray-500"}`}>
                    <span
                      className={`inline-block w-3 h-3 rounded-sm shrink-0 mr-2 align-middle ${linked ? "" : "opacity-50"}`}
                      style={{ backgroundColor: s.color }}
                      aria-hidden
                    />
                    {s.category}
                  </td>
                  <td className={`py-1.5 text-right pr-2 tabular-nums ${linked ? "" : "text-gray-500"}`}>
                    {pctOf(s.value)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {used.length === 0 && !showAll && (
          <p className="px-2 py-3 text-center text-sm text-gray-400">Nothing spent yet.</p>
        )}
        {unused > 0 && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            aria-expanded={showAll}
            className="flex w-full items-center justify-center gap-1.5 px-2 pt-2.5 pb-1 text-xs text-gray-400 hover:text-white transition-colors"
          >
            {showAll ? "Show less" : used.length === 0 ? `Show ${unused} categories` : `Show ${unused} more`}
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showAll ? "rotate-180" : ""}`} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

export default memo(BudgetPie);
