"use client";

import { Plus } from "lucide-react";
import { BUCKET_LABELS, NET_WORTH_BUCKETS, type NetWorthBucket, type NetWorthItem } from "@/lib/netWorth/items";
import { BUCKET_COLORS, fmtCents, updatedLine } from "@/components/netWorth/format";

type ManualTab = "assets" | "liabilities";

const EMPTY: Record<NetWorthBucket, string> = {
  cash: "No bank accounts yet.",
  investments: "No investment accounts yet.",
  physical: "Add a home, car or anything else you own with +.",
  liabilities: "Nothing owed.",
};

function Row({ item, onEdit }: { item: NetWorthItem; onEdit?: () => void }) {
  const line = updatedLine(item);
  const body = (
    <>
      <div className="min-w-0">
        <p className="text-gray-100 truncate">{item.name}</p>
        <p className={`text-xs ${line.warn ? "text-[#F9B43B]" : "text-gray-500"}`}>{line.text}</p>
      </div>
      <p className="shrink-0 font-semibold text-white tabular-nums">{fmtCents(item.value)}</p>
    </>
  );
  const cls = "flex w-full items-center justify-between gap-3 py-2.5 text-left";
  return onEdit ? (
    <button type="button" onClick={onEdit} className={`${cls} -mx-2 px-2 rounded-md hover:bg-[#2f2f2f]`} title="Edit">
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/**
 * Account Balances: one card per bucket. Stash accounts in the user's order
 * (never re-sorted), then unlinked brokerage accounts, then what was entered
 * by hand — which is edited here: a row opens it, + adds one.
 */
export default function AccountBalanceCards({
  items,
  ready,
  onAdd,
  onEdit,
}: {
  items: NetWorthItem[];
  ready: boolean;
  onAdd: (tab: ManualTab) => void;
  onEdit: (manualId: string, tab: ManualTab) => void;
}) {
  return (
    <section>
      <h2 className="text-white font-semibold text-lg mb-3">Account Balances</h2>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {NET_WORTH_BUCKETS.map((bucket) => {
          // A zero account says nothing (as before); a manual row always shows.
          const list = items.filter((i) => i.bucket === bucket && (i.manualId || Math.abs(i.value) >= 0.005));
          const tab: ManualTab | null = bucket === "physical" ? "assets" : bucket === "liabilities" ? "liabilities" : null;
          return (
            <div key={bucket} className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1">
                <h3 className="text-white font-semibold flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: BUCKET_COLORS[bucket] }} aria-hidden />
                  {BUCKET_LABELS[bucket]}
                </h3>
                {tab && (
                  <button
                    type="button"
                    onClick={() => onAdd(tab)}
                    className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-[#2f2f2f]"
                    aria-label={tab === "assets" ? "Add asset" : "Add liability"}
                    title={tab === "assets" ? "Add asset" : "Add liability"}
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                )}
              </div>
              {!ready ? (
                <p className="py-2 text-sm text-gray-500">Loading…</p>
              ) : list.length === 0 ? (
                <p className="py-2 text-sm text-gray-500">{EMPTY[bucket]}</p>
              ) : (
                <div className="divide-y divide-charcoal-dark">
                  {list.map((item) => (
                    <Row
                      key={item.key}
                      item={item}
                      onEdit={item.manualId && tab ? () => onEdit(item.manualId as string, tab) : undefined}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
