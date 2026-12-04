"use client";

import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import type { Change } from "@/lib/netWorth/chart";
import { BUCKET_LABELS, NET_WORTH_BUCKETS, type NetWorthTotals } from "@/lib/netWorth/items";
import { BUCKET_COLORS, fmtPct, fmtSignedWhole, fmtWhole, shortDate } from "@/components/netWorth/format";

function ChangeChip({ change, label }: { change: Change; label: string }) {
  const up = change.change >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  const what = change.exact ? label : `since ${shortDate(change.from)}`;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium tabular-nums ${
        up ? "bg-[#50C878]/15 text-[#50C878]" : "bg-[#FF5C5C]/15 text-[#FF5C5C]"
      }`}
      title={`Change since the end of ${shortDate(change.from, true)}`}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden />
      {fmtSignedWhole(change.change)} {what}
      {change.pct !== null && ` (${fmtPct(change.pct)})`}
    </span>
  );
}

/** The big number, how it moved this year and this month, and its four parts. */
export default function NetWorthHero({
  totals,
  ytd,
  mom,
  ready,
}: {
  totals: NetWorthTotals;
  ytd: Change | null;
  mom: Change | null;
  ready: boolean;
}) {
  const value: Record<(typeof NET_WORTH_BUCKETS)[number], number> = {
    cash: totals.cash,
    investments: totals.investments,
    physical: totals.physical,
    liabilities: totals.liabilities,
  };
  // Each bar is that part's share of everything owned (liabilities too: how
  // much of what you own is owed).
  const base = Math.max(totals.assets, 0);

  return (
    <section className="rounded-xl bg-[#252525] border border-charcoal-dark p-5">
      <h2 className="text-white font-semibold text-lg">Net Worth</h2>
      <p className="mt-1 text-4xl sm:text-5xl font-bold text-white tabular-nums tracking-tight">
        {ready ? fmtWhole(totals.netWorth) : <span className="text-gray-500">—</span>}
      </p>
      {ready && (ytd || mom) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {ytd && <ChangeChip change={ytd} label="YTD" />}
          {mom && (!ytd || mom.from !== ytd.from) && <ChangeChip change={mom} label="MoM" />}
        </div>
      )}
      <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-4">
        {NET_WORTH_BUCKETS.map((bucket) => {
          const share = base > 0 ? Math.min(100, Math.max(0, (value[bucket] / base) * 100)) : 0;
          return (
            <div key={bucket} className="min-w-0">
              <div className="h-1.5 rounded-full bg-[#1e1e1e] overflow-hidden">
                <div className="h-full rounded-full" style={{ width: `${ready ? share : 0}%`, backgroundColor: BUCKET_COLORS[bucket] }} />
              </div>
              <p className="mt-2 text-xs text-gray-400 truncate">{BUCKET_LABELS[bucket]}</p>
              <p className="text-white font-semibold tabular-nums">{ready ? fmtWhole(value[bucket]) : "—"}</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
