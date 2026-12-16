"use client";

import { memo, useMemo } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";
import { useBudgetHighlight } from "@/components/BudgetHighlight";

export type BudgetSlice = { category: string; value: number; color: string };

/** The color square and slice for purchases with no category yet. */
export const AWAITING_CATEGORY = "Awaiting category";
export const AWAITING_COLOR = "#7C8087";
/** Over budget, said quietly: the ring's "$244 over" and the table's Left column. */
export const OVER_TEXT_CLASS = "text-[#D9A78B]";

const UNSPENT = "__unspent__";

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const whole = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/**
 * Budget Usage: the budget as a ring that fills up, with what it adds up to in
 * the middle. The Budget table beside it is its legend: both read the
 * highlighted category from BudgetHighlight, which alone decides the border
 * (faded by `.budget-slice` in globals.css), the middle and the lit row.
 */
function BudgetPie({
  slices,
  spent,
  budget,
}: {
  /** Every category, spent on or not. */
  slices: BudgetSlice[];
  spent: number;
  budget: number;
}) {
  const { active, enter, leave } = useBudgetHighlight();

  const used = useMemo(
    () => slices.filter((s) => s.value > 0).sort((a, b) => b.value - a.value),
    [slices],
  );
  const ring = useMemo(() => {
    const unspent = Math.max(budget - used.reduce((sum, s) => sum + s.value, 0), 0);
    return unspent > 0.004 ? [...used, { category: UNSPENT, value: unspent, color: "#363636" }] : used;
  }, [used, budget]);

  const onSlice = (d: { category?: string }) => {
    if (d?.category && d.category !== UNSPENT) enter(d.category);
  };

  const pctOf = (value: number) => `${((value / budget) * 100).toFixed(1)}%`;
  const shown = active ? used.find((s) => s.category === active) : undefined;
  const overBy = Math.round(spent * 100) - Math.round(budget * 100);

  return (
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
                <p className={`mt-1 text-xs tabular-nums ${OVER_TEXT_CLASS}`}>
                  {overBy < 100 ? money(overBy / 100) : whole(overBy / 100)} over
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default memo(BudgetPie);
