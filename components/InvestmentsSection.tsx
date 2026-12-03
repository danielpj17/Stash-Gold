"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, TrendingUp } from "lucide-react";
import type { InvestmentConnection, LiveState } from "@/lib/plaid/holdings";
import { nyDate } from "@/lib/quotes/live";
import {
  CASH_LINE_ID,
  holdingLabel,
  investmentAccountKind,
  todayWithExtended,
  type AccountView,
  type HoldingView,
  type InvestmentsSummary,
} from "@/lib/plaid/investments";

/** What `/api/investments` returns once migration 014 is in. */
export type InvestmentsData = InvestmentsSummary & {
  available: true;
  connections: InvestmentConnection[];
  /** Live prices' state when Net Worth asked for them (lib/quotes/); null without. */
  live: LiveState | null;
};

const GAIN = "text-[#50C878]";
const LOSS = "text-[#FF5C5C]";

function money(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function signedMoney(n: number): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;
}

function pctText(n: number | null): string {
  if (n === null) return "—";
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(2)}%`;
}

function signedPct(n: number | null): string {
  return n === null ? "" : ` (${pctText(n)})`;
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

/** "Today" when the prices are today's (New York), else the day they belong to: "Fri, Nov 27". */
function dayLabel(sessionDate: string | null): string {
  if (!sessionDate || sessionDate === nyDate(new Date().toISOString())) return "Today";
  const [y, m, d] = sessionDate.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function clockTime(isoTime: string): string {
  return new Date(isoTime).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function extendedLabel(session: "pre" | "post"): string {
  return session === "pre" ? "Pre-market" : "After hours";
}

/** "7:59 PM", or "Fri 7:59 PM" when that wasn't today. */
function tradeTime(isoTime: string): string {
  const d = new Date(isoTime);
  if (d.toDateString() === new Date().toDateString()) return clockTime(isoTime);
  return `${d.toLocaleDateString("en-US", { weekday: "short" })} ${clockTime(isoTime)}`;
}

/** The tooltip on a "Today" figure that has pre-market or after-hours trading folded in. */
function extendedNote(ext: { session: "pre" | "post"; asOf: string; change: number }): string {
  return (
    `Includes ${extendedLabel(ext.session).toLowerCase()}: ${signedMoney(ext.change)} as of ${tradeTime(ext.asOf)} ` +
    "(every exchange, 15 minutes delayed). Value stays at the official close, like the brokerage's."
  );
}

/** Where a holding's price came from, for its tooltip. */
function priceOrigin(h: HoldingView): string {
  switch (h.priceSource) {
    case "iex":
      return `Live (IEX, real time)${h.priceAsOf ? `, ${clockTime(h.priceAsOf)}` : ""}`;
    case "delayed":
      return `All exchanges, 15 minutes delayed${h.priceAsOf ? `, ${clockTime(h.priceAsOf)}` : ""}`;
    case "close":
      return `Close${h.priceDate ? `, ${shortDate(h.priceDate)}` : ""}`;
    default:
      return `The brokerage's price${h.priceDate ? `, ${shortDate(h.priceDate)}` : ""} (updated daily)`;
  }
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
    <Link href="/settings/bank-connections" className="text-[#50C878] hover:brightness-110">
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

/** A signed amount over its percent, green or red (a Fidelity positions cell); "—" with a reason when unknown. */
function DeltaStack({ value, pct, unknown, title }: { value: number | null; pct: number | null; unknown: string; title?: string }) {
  if (value === null) {
    return (
      <span className="text-gray-500" title={unknown}>
        —
      </span>
    );
  }
  return (
    <span className={`block ${tone(value)} tabular-nums`} title={title}>
      <span className="block">{signedMoney(value)}</span>
      {pct !== null && <span className="block text-xs">{pctText(pct)}</span>}
    </span>
  );
}

function signedPrice(n: number): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${price(Math.abs(n))}`;
}

/** The 52-week low and high with a dot where the price sits between them. */
function RangeBar({ range, at }: { range: { low: number; high: number }; at: number | null }) {
  const span = range.high - range.low;
  const pos = at === null ? null : span > 0 ? Math.min(1, Math.max(0, (at - range.low) / span)) : 0.5;
  return (
    <div className="w-32 ml-auto" title={`52-week low ${price(range.low)} · high ${price(range.high)}`}>
      <div className="relative h-1 mt-2 rounded-full bg-gray-600">
        {pos !== null && (
          <span
            className="absolute top-1/2 w-2 h-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#50C878]"
            style={{ left: `${pos * 100}%` }}
            aria-hidden
          />
        )}
      </div>
      <div className="mt-1.5 flex justify-between gap-2 text-[11px] text-gray-500 tabular-nums">
        <span>{price(range.low)}</span>
        <span>{price(range.high)}</span>
      </div>
    </div>
  );
}

const CELL = "py-2 px-2 text-right whitespace-nowrap";
const NO_RANGE = "Mutual funds have no 52-week range here (one price a day, from the brokerage).";

/**
 * An account's positions, laid out like Fidelity's: last price and its change,
 * today's and total gain/loss ($ over %), current value over percent of
 * account, quantity, cost basis over average cost, 52-week range. Wider than
 * a phone, so it scrolls sideways with the symbol column pinned.
 */
function HoldingsTable({ holdings, day, preMarket }: { holdings: HoldingView[]; day: string; preMarket: boolean }) {
  if (holdings.length === 0) {
    return <p className="px-4 pb-3 text-xs text-gray-500">No holdings read yet — only the balance.</p>;
  }
  const sticky = "sticky left-0 z-10 bg-[#1F1F1F]";
  return (
    <div className="overflow-x-auto pb-2">
      <table className="w-full min-w-[54rem] text-sm">
        <thead>
          <tr className="text-xs text-gray-400 border-b border-charcoal-dark">
            <th className={`${sticky} py-1.5 pl-4 pr-2 font-medium text-left`}>Symbol</th>
            <th className="py-1.5 px-2 font-medium text-right">Last price</th>
            <th className="py-1.5 px-2 font-medium text-right">{day === "Today" ? "Today's" : day} gain/loss</th>
            <th className="py-1.5 px-2 font-medium text-right">Total gain/loss</th>
            <th className="py-1.5 px-2 font-medium text-right">Current value</th>
            <th className="py-1.5 px-2 font-medium text-right">Quantity</th>
            <th className="py-1.5 px-2 font-medium text-right">Cost basis</th>
            <th className="py-1.5 pl-2 pr-4 font-medium text-right">52-week range</th>
          </tr>
        </thead>
        <tbody>
          {holdings.map((h) => {
            const today = todayWithExtended(h, preMarket);
            return (
            <tr key={h.securityId} className="border-b border-charcoal-dark/60 last:border-0 align-top">
              <td className={`${sticky} py-2 pl-4 pr-2 min-w-[8rem] max-w-[12rem]`}>
                <span className="block text-white font-medium">{holdingLabel(h)}</span>
                <span className="block text-xs text-gray-500 truncate">
                  {h.securityId === CASH_LINE_ID ? (h.ticker ?? "Uninvested cash (core money market)") : h.name}
                </span>
              </td>

              <td className={`${CELL} tabular-nums`} title={h.isCash ? undefined : priceOrigin(h)}>
                {!h.isCash && h.price !== null && (
                  <>
                    <span className="block text-gray-200">
                      {price(h.price)}
                      {(h.priceSource === "iex" || h.priceSource === "delayed") && (
                        <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-[#50C878] align-middle" aria-label="live" />
                      )}
                    </span>
                    {h.priceChange !== null && <span className={`block text-xs ${tone(h.priceChange)}`}>{signedPrice(h.priceChange)}</span>}
                  </>
                )}
              </td>

              <td className={CELL}>
                {!h.isCash && (
                  <DeltaStack
                    value={today.change}
                    pct={today.pct}
                    unknown={NO_TODAY}
                    title={
                      h.extended
                        ? `${extendedLabel(h.extended.session)} ${price(h.extended.price)} at ${tradeTime(h.extended.asOf)}. ${extendedNote(h.extended)}`
                        : h.pendingToday && !preMarket
                          ? "Priced once a day, after the close: today's price isn't out yet"
                          : h.changeSince && !preMarket
                            ? `Since the ${shortDate(h.changeSince)} close`
                            : undefined
                    }
                  />
                )}
              </td>

              <td className={CELL}>
                {!h.isCash && <DeltaStack value={h.gain} pct={h.gainPct} unknown={NO_TOTAL} title="Since bought, against cost basis" />}
              </td>

              <td className={`${CELL} tabular-nums`}>
                <span className="block text-white">{h.value === null ? "—" : money(h.value)}</span>
                {h.percentOfAccount !== null && (
                  <span className="block text-xs text-gray-500" title="Percent of account">
                    {h.percentOfAccount.toFixed(2)}%
                  </span>
                )}
              </td>

              <td className={`${CELL} text-gray-300 tabular-nums`}>{h.isCash ? "" : quantity(h.quantity)}</td>

              <td className={`${CELL} tabular-nums`}>
                {!h.isCash &&
                  (h.costBasis === null ? (
                    <span className="text-gray-500" title={NO_TOTAL}>
                      —
                    </span>
                  ) : (
                    <>
                      <span className="block text-gray-200">{money(h.costBasis)}</span>
                      {h.averageCost !== null && (
                        <span className="block text-xs text-gray-500" title="Average cost basis per share">
                          {price(h.averageCost)}/sh
                        </span>
                      )}
                    </>
                  ))}
              </td>

              <td className="py-2 pl-2 pr-4 text-right">
                {h.isCash ? null : h.range52 ? (
                  <RangeBar range={h.range52} at={h.price} />
                ) : (
                  <span className="text-gray-500" title={h.priceSource === "brokerage" ? NO_RANGE : "Not read yet"}>
                    —
                  </span>
                )}
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AccountRow({
  account: a,
  labelFor,
  day,
  preMarket,
}: {
  account: AccountView;
  labelFor: (id: string) => string;
  day: string;
  preMarket: boolean;
}) {
  const [open, setOpen] = useState(false);
  const today = todayWithExtended(a, preMarket);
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
          {/* The name you gave it in Stash when it feeds a Stash account; the brokerage's below. */}
          <span className="block text-white truncate">
            {a.linkedAccountId ? labelFor(a.linkedAccountId) : a.name}
            {!a.linkedAccountId && a.mask && <span className="text-gray-500"> ••{a.mask}</span>}
          </span>
          <span className="block text-xs text-gray-500 truncate">
            {a.linkedAccountId ? `${a.name}${a.mask ? ` ••${a.mask}` : ""} · ` : ""}
            {investmentAccountKind(a.subtype)}
            {a.institution ? ` · ${a.institution}` : ""}
          </span>
        </span>
        <span className="text-right shrink-0 text-xs">
          <span className="block text-sm text-white font-semibold tabular-nums">{a.value === null ? "—" : money(a.value)}</span>
          <span className="block">
            <span className="text-gray-500">{day} </span>
            <Delta
              value={today.change}
              pct={today.pct}
              unknown={NO_TODAY}
              title={a.extended ? extendedNote(a.extended) : undefined}
            />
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
          {a.priceDate && !a.live && <p className="px-4 pt-2 text-xs text-gray-500">Prices as of {shortDate(a.priceDate)}</p>}
          <HoldingsTable holdings={a.holdings} day={day} preMarket={preMarket} />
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
  // Pre-market trading has started: "today" is the new day, measured from the
  // last close, not that session's move (lib/plaid/investments.ts todayWithExtended).
  const preMarket = totals.extended?.session === "pre";
  const day = preMarket ? "Today" : dayLabel(totals.priceDate);
  const since = preMarket ? totals.priceDate : totals.changeSince;
  const today = todayWithExtended(totals, preMarket);
  const anyLive = data.accounts.some((a) => a.live);
  const market = data.live?.market ?? null;
  let status: ReactNode = totals.priceDate ? `Prices as of ${shortDate(totals.priceDate)}` : null;
  if (anyLive && market?.open) {
    status = (
      <span className="inline-flex items-center gap-1.5">
        <span className="w-2 h-2 rounded-full bg-[#50C878] animate-pulse" aria-hidden />
        Live{data.live?.fetchedAt ? ` · ${clockTime(data.live.fetchedAt)}` : ""}
      </span>
    );
  } else if (anyLive && market) {
    status = `Market closed${totals.priceDate ? ` · ${shortDate(totals.priceDate)} close` : ""}`;
  }

  return (
    <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
      <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-white font-semibold flex items-center gap-2">
          <TrendingUp className="w-4 h-4 text-[#50C878]" aria-hidden />
          Investments
        </h2>
        <span className="text-xs text-gray-400 flex items-center gap-2">
          {status}
          {data.live?.stale && (
            <span className="text-amber-300" title="The last price check failed; Stash tries again on its own.">
              · may be out of date
            </span>
          )}
        </span>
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
                  {day}
                  {since ? ` (since the ${shortDate(since)} close)` : ""}
                  {totals.extended ? ` · incl. ${extendedLabel(totals.extended.session).toLowerCase()}` : ""}
                </p>
                <p className="text-xl font-semibold">
                  <Delta
                    value={today.change}
                    pct={today.pct}
                    unknown={NO_TODAY}
                    title={totals.extended ? extendedNote(totals.extended) : undefined}
                  />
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
                <AccountRow key={a.accountId} account={a} labelFor={labelFor} day={day} preMarket={preMarket} />
              ))}
            </ul>

            <p className="text-xs text-gray-500">
              {linked.length === 0
                ? "Added to Total Net Worth (not liquid). "
                : linked.length === data.accounts.length
                  ? "Counted once, through the Stash account each feeds (Account Balances). "
                  : "Accounts that feed a Stash account count there; the rest are added to Total Net Worth. "}
              {day} is price movement since the previous close; Total is against what was paid.{" "}
              {anyLive
                ? "Stocks and ETFs are priced live while this page is open and the market is; mutual funds price once a day after the close. Pre-market and after-hours trading (15 minutes delayed) is included in Today but not in Value, which stays at the official close like the brokerage's. Shares and cost basis update daily."
                : "Prices update daily, from the brokerage."}{" "}
              Nothing here touches your budget.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
