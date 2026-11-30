"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, TrendingUp } from "lucide-react";
import type { InvestmentConnection } from "@/lib/plaid/holdings";
import {
  CASH_LINE_ID,
  holdingLabel,
  investmentAccountKind,
  type AccountView,
  type HoldingView,
  type InvestmentsSummary,
} from "@/lib/plaid/investments";

/** What `/api/investments` returns once migration 014 is in. */
export type InvestmentsData = InvestmentsSummary & { available: true; connections: InvestmentConnection[] };

const GAIN = "text-[#50C878]";
const LOSS = "text-[#FF5C5C]";

function money(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function signedMoney(n: number): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;
}

function signedPct(n: number | null): string {
  if (n === null) return "";
  return ` (${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(2)}%)`;
}

function tone(n: number | null): string {
  if (n === null || n === 0) return "text-gray-300";
  return n > 0 ? GAIN : LOSS;
}

/** "2026-11-27" → "Nov 27", read as a calendar day (no timezone shift). */
function shortDate(d: string | null): string {
  if (!d) return "";
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, m - 1, day).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function quantity(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function price(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

const NO_TODAY = "Shows once there's a previous price to compare with.";
const NO_TOTAL = "The brokerage didn't report what was paid for this.";

/** A signed amount and percent, green or red; "—" with a reason when unknown. */
function Delta({
  value,
  pct,
  unknown,
  title,
  className = "",
}: {
  value: number | null;
  pct: number | null;
  unknown: string;
  title?: string;
  className?: string;
}) {
  if (value === null) {
    return (
      <span className={`text-gray-500 ${className}`} title={unknown}>
        —
      </span>
    );
  }
  return (
    <span className={`${tone(value)} tabular-nums ${className}`} title={title}>
      {signedMoney(value)}
      {signedPct(pct)}
    </span>
  );
}

/** One line per connection whose holdings aren't flowing, saying what fixes it. */
function connectionNote(c: InvestmentConnection): ReactNode | null {
  const settings = (
    <Link href="/settings" className="text-[#50C878] hover:brightness-110">
      Settings → Bank connections
    </Link>
  );
  switch (c.state) {
    case "ok":
      return null;
    case null:
      return <>{c.institution}&apos;s holdings haven&apos;t been read yet. They arrive within the hour, or press Sync now in {settings}.</>;
    case "not_ready":
      return <>Plaid is still gathering {c.institution}&apos;s holdings. They usually arrive within minutes.</>;
    case "consent_required":
      return <>{c.institution} hasn&apos;t shared holdings with Stash yet. Allow it in {settings}.</>;
    case "unavailable":
      return <>Plaid doesn&apos;t offer holdings for {c.institution}{c.detail ? ` (${c.detail})` : ""}. Balances still show.</>;
    case "login_required":
      return <>{c.institution} needs you to sign in again, in {settings}.</>;
    default:
      return <>Couldn&apos;t read {c.institution}&apos;s holdings{c.detail ? ` (${c.detail})` : ""}. Stash retries on its own.</>;
  }
}

function HoldingsTable({ holdings }: { holdings: HoldingView[] }) {
  if (holdings.length === 0) {
    return <p className="px-4 pb-3 text-xs text-gray-500">No holdings read yet — only the balance.</p>;
  }
  return (
    <div className="overflow-x-auto px-2 pb-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-400 border-b border-charcoal-dark">
            <th className="py-1.5 px-2 font-medium">Holding</th>
            <th className="py-1.5 px-2 font-medium text-right hidden sm:table-cell">Shares</th>
            <th className="py-1.5 px-2 font-medium text-right hidden sm:table-cell">Price</th>
            <th className="py-1.5 px-2 font-medium text-right">Value</th>
            <th className="py-1.5 px-2 font-medium text-right">Today</th>
            <th className="py-1.5 px-2 font-medium text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          {holdings.map((h) => (
            <tr key={h.securityId} className="border-b border-charcoal-dark/60 last:border-0 align-top">
              <td className="py-1.5 px-2 min-w-[7rem]">
                <span className="block text-white font-medium">{holdingLabel(h)}</span>
                <span className="block text-xs text-gray-500 truncate max-w-[16rem]">
                  {h.securityId === CASH_LINE_ID ? (h.ticker ?? "Uninvested cash (core money market)") : h.name}
                </span>
              </td>
              <td className="py-1.5 px-2 text-right text-gray-300 tabular-nums hidden sm:table-cell">
                {h.isCash ? "" : quantity(h.quantity)}
              </td>
              <td className="py-1.5 px-2 text-right text-gray-300 tabular-nums hidden sm:table-cell">
                {h.isCash || h.price === null ? "" : price(h.price)}
              </td>
              <td className="py-1.5 px-2 text-right text-white tabular-nums">{h.value === null ? "—" : money(h.value)}</td>
              <td className="py-1.5 px-2 text-right whitespace-nowrap">
                {h.isCash ? (
                  ""
                ) : (
                  <Delta
                    value={h.dayChange}
                    pct={h.dayChangePct}
                    unknown={NO_TODAY}
                    title={h.changeSince ? `Since the ${shortDate(h.changeSince)} close` : undefined}
                  />
                )}
              </td>
              <td className="py-1.5 px-2 text-right whitespace-nowrap">
                {h.isCash ? "" : <Delta value={h.gain} pct={h.gainPct} unknown={NO_TOTAL} title="Since bought, against cost basis" />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AccountRow({ account: a, labelFor }: { account: AccountView; labelFor: (id: string) => string }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-start gap-2 px-3 py-2.5 text-left hover:bg-[#2C2C2C] transition-colors"
      >
        {open ? (
          <ChevronDown className="w-4 h-4 mt-0.5 shrink-0 text-gray-400" aria-hidden />
        ) : (
          <ChevronRight className="w-4 h-4 mt-0.5 shrink-0 text-gray-400" aria-hidden />
        )}
        <span className="flex-1 min-w-0">
          <span className="block text-white truncate">
            {a.name}
            {a.mask && <span className="text-gray-500"> ••{a.mask}</span>}
          </span>
          <span className="block text-xs text-gray-500 truncate">
            {investmentAccountKind(a.subtype)}
            {a.institution ? ` · ${a.institution}` : ""}
            {a.linkedAccountId ? ` · in ${labelFor(a.linkedAccountId)}` : ""}
          </span>
        </span>
        <span className="text-right shrink-0 text-xs">
          <span className="block text-sm text-white font-semibold tabular-nums">{a.value === null ? "—" : money(a.value)}</span>
          <span className="block">
            <span className="text-gray-500">Today </span>
            <Delta value={a.dayChange} pct={a.dayChangePct} unknown={NO_TODAY} />
          </span>
          <span className="block">
            <span className="text-gray-500">Total </span>
            <Delta
              value={a.gain}
              pct={a.gainPct}
              unknown={NO_TOTAL}
              title={a.gainComplete ? undefined : "Covers only the holdings with a cost basis"}
            />
          </span>
        </span>
      </button>
      {open && (
        <div className="bg-[#1F1F1F] border-t border-charcoal-dark">
          {a.priceDate && <p className="px-4 pt-2 text-xs text-gray-500">Prices as of {shortDate(a.priceDate)}</p>}
          <HoldingsTable holdings={a.holdings} />
        </div>
      )}
    </li>
  );
}

/**
 * Net Worth → Investments: each brokerage account a bank connection feeds,
 * with its holdings, today's change and the total gain against cost basis.
 * Figures come from lib/plaid/investments.ts; this only lays them out.
 */
export default function InvestmentsSection({ data, labelFor }: { data: InvestmentsData; labelFor: (id: string) => string }) {
  const notes = data.connections.map((c) => ({ id: c.itemId, note: connectionNote(c) })).filter((n) => n.note !== null);
  if (data.accounts.length === 0 && notes.length === 0) return null;
  const { totals } = data;
  const linked = data.accounts.filter((a) => a.linkedAccountId);

  return (
    <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
      <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-white font-semibold flex items-center gap-2">
          <TrendingUp className="w-4 h-4 text-[#50C878]" aria-hidden />
          Investments
        </h2>
        {totals.priceDate && <span className="text-xs text-gray-400">Prices as of {shortDate(totals.priceDate)}</span>}
      </div>

      <div className="p-4 space-y-4">
        {notes.map((n) => (
          <p key={n.id} className="rounded-md bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-sm text-amber-200">
            {n.note}
          </p>
        ))}

        {data.accounts.length > 0 && (
          <>
            <div className="grid gap-3 grid-cols-1 sm:grid-cols-3">
              <div>
                <p className="text-xs text-gray-400">Value</p>
                <p className="text-xl font-semibold text-white tabular-nums">{money(totals.value)}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">
                  Today{totals.changeSince ? ` (since the ${shortDate(totals.changeSince)} close)` : ""}
                </p>
                <p className="text-xl font-semibold">
                  <Delta value={totals.dayChange} pct={totals.dayChangePct} unknown={NO_TODAY} />
                </p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Total gain</p>
                <p className="text-xl font-semibold">
                  <Delta value={totals.gain} pct={totals.gainPct} unknown={NO_TOTAL} />
                </p>
              </div>
            </div>

            <ul className="rounded-lg border border-charcoal-dark divide-y divide-charcoal-dark overflow-hidden">
              {data.accounts.map((a) => (
                <AccountRow key={a.accountId} account={a} labelFor={labelFor} />
              ))}
            </ul>

            <p className="text-xs text-gray-500">
              {linked.length === 0
                ? "Added to Total Net Worth (not liquid). "
                : linked.length === data.accounts.length
                  ? "Counted once, through the Stash account each feeds (Account Balances). "
                  : "Accounts that feed a Stash account count there; the rest are added to Total Net Worth. "}
              Today is price movement since the previous close; Total is against what was paid. Plaid updates holdings a
              few times a day at most, not live. Nothing here touches your budget.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
