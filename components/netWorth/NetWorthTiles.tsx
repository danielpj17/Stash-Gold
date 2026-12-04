"use client";

import type { Change } from "@/lib/netWorth/chart";
import type { NetWorthTotals } from "@/lib/netWorth/items";
import type { CashFlowSummary } from "@/services/netWorthService";
import { BAD, GOOD, fmtPct, fmtSignedWhole, fmtWhole, shortDate } from "@/components/netWorth/format";

function Tile({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 min-w-0">
      <p className="text-sm text-gray-400 truncate" title={title}>
        {title}
      </p>
      {children}
    </div>
  );
}

const valueClass = "mt-1 text-2xl font-semibold text-white tabular-nums truncate";

/** "+4.8% MoM", green when it moved the good way. */
function MonthChange({ change, upIsGood }: { change: Change | null; upIsGood: boolean }) {
  if (!change) return <p className="mt-1 text-xs text-gray-500">No history yet</p>;
  const good = change.change === 0 || (change.change > 0) === upIsGood;
  const label = change.exact ? "MoM" : `since ${shortDate(change.from)}`;
  return (
    <p className="mt-1 text-xs tabular-nums" style={{ color: good ? GOOD : BAD }}>
      {change.pct !== null ? fmtPct(change.pct) : fmtSignedWhole(change.change)} {label}
    </p>
  );
}

function savingsTone(rate: number): { label: string; color: string } {
  if (rate >= 20) return { label: "Healthy", color: GOOD };
  if (rate >= 0) return { label: "Low", color: "#F9B43B" };
  return { label: "Negative", color: BAD };
}

export default function NetWorthTiles({
  totals,
  assetsMom,
  liabilitiesMom,
  cashFlow,
  monthLabel,
  ready,
}: {
  totals: NetWorthTotals;
  assetsMom: Change | null;
  liabilitiesMom: Change | null;
  cashFlow: CashFlowSummary;
  monthLabel: string;
  ready: boolean;
}) {
  const flow = cashFlow.earning - cashFlow.spending;
  const rate = cashFlow.earning > 0 ? (cashFlow.saving / cashFlow.earning) * 100 : null;
  const tone = rate !== null ? savingsTone(rate) : null;
  const dash = <span className="text-gray-500">—</span>;

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-2 2xl:grid-cols-4 gap-3">
      <Tile title="Total Assets">
        <p className={valueClass}>{ready ? fmtWhole(totals.assets) : dash}</p>
        {ready && <MonthChange change={assetsMom} upIsGood />}
      </Tile>
      <Tile title="Total Liabilities">
        <p className={valueClass}>{ready ? fmtWhole(totals.liabilities) : dash}</p>
        {ready && <MonthChange change={liabilitiesMom} upIsGood={false} />}
      </Tile>
      <Tile title="Investable Net Worth">
        <p className={valueClass}>{ready ? fmtWhole(totals.investable) : dash}</p>
        <p className="mt-1 text-xs text-gray-500">Cash + investments − cards</p>
      </Tile>
      <Tile title={`Cash Flow · ${monthLabel}`}>
        <p className={valueClass} style={ready ? { color: flow >= 0 ? GOOD : BAD } : undefined}>
          {ready ? fmtSignedWhole(flow) : dash}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-gray-400">
          {!ready ? (
            <span className="text-gray-500">—</span>
          ) : rate !== null && tone ? (
            <>
              <span className="tabular-nums">Savings rate {rate.toFixed(0)}%</span>
              <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ color: tone.color, backgroundColor: `${tone.color}26` }}>
                {tone.label}
              </span>
            </>
          ) : (
            <span className="text-gray-500">No income logged</span>
          )}
        </p>
      </Tile>
    </div>
  );
}
