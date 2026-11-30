"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, Building2, CheckCircle2, Loader2, Mail, RefreshCw } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import { useAccounts } from "@/contexts/AccountsContext";
import { useExpensesData } from "@/contexts/ExpensesDataContext";
import { fmtCents, fmtWhen, reasonLabel, statusLabel } from "@/lib/emailSyncLabels";
import type { BankBalance } from "@/lib/plaid/balances";
import type { Coverage, SourceStats } from "@/lib/syncStatus";
import {
  computeAccountBalances,
  getAccountAnchors,
  getStatementBalanceInputs,
  type AccountAnchor,
  type StatementBalanceInputs,
} from "@/services/accountBalancesService";

type Feed = {
  institution: string | null;
  mask: string | null;
  status: string;
  mode: string;
  lastSyncedAt: string | null;
  startDate: string;
};
type AccountStatus = {
  id: string;
  name: string;
  kind: string;
  email: { setUp: boolean; source: string | null; stats: SourceStats };
  plaid: { feeds: Feed[]; stats: SourceStats };
  coverage: Coverage;
  bankBalance: BankBalance | null;
};
type Status = {
  windowDays: number;
  email: {
    mode: "shadow" | "live" | "off";
    lastHeartbeatAt: string | null;
    heartbeatStale: boolean;
    heartbeatError: string | null;
    lastEmailAt: string | null;
    needsALook: number;
    unknownAccount: number;
  };
  plaid: {
    configured: boolean;
    connections: Array<{
      id: string;
      institution: string | null;
      status: string;
      statusDetail: string | null;
      mode: string;
      lastSyncedAt: string | null;
      startDate: string;
      waiting: number;
      autoRefresh: boolean;
      refreshRequestedAt: string | null;
      refreshUnsupported: boolean;
      bankUpdatedAt: string | null;
    }>;
  };
  accounts: AccountStatus[];
  recent: Array<{
    id: string;
    source: "email" | "plaid";
    receivedAt: string;
    status: string;
    reason: string | null;
    wouldBe: string | null;
    accountName: string | null;
    merchantName: string | null;
    amountCents: number | null;
    subject: string | null;
  }>;
};

function fmtMoney(n: number): string {
  const s = Math.abs(n).toLocaleString("en-US", { style: "currency", currency: "USD" });
  return n < 0 ? `(${s})` : s;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** "ok" | "warn" | "off": a dot's color and nothing more. */
function Dot({ tone }: { tone: "ok" | "warn" | "bad" | "off" }) {
  const color = { ok: "bg-[#50C878]", warn: "bg-amber-400", bad: "bg-red-400", off: "bg-gray-600" }[tone];
  return <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${color}`} aria-hidden />;
}

function statsLine(s: SourceStats, kind: "email" | "plaid"): string {
  if (s.total === 0) return kind === "email" ? "No alerts" : "No lines";
  const allShadow = s.shadow === s.total;
  const parts: string[] = [];
  if (s.added) parts.push(`${s.added} ${allShadow ? "would be added" : "added"}`);
  if (s.matched) parts.push(`${s.matched} ${kind === "plaid" ? "already in Stash" : "matched or updated"}`);
  if (s.asked) parts.push(`${s.asked} asked which`);
  if (s.skipped) parts.push(`${s.skipped} skipped`);
  if (s.waiting) parts.push(`${s.waiting} waiting`);
  if (s.problem) parts.push(`${s.problem} couldn't be read`);
  const head = plural(s.total, kind === "email" ? "alert" : "line");
  return `${head}: ${parts.join(" · ")}${s.shadow && !allShadow ? ` (${s.shadow} in shadow)` : ""}`;
}

export default function SyncStatusPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const { activeAccounts } = useAccounts();
  const { allRows, allTransfers } = useExpensesData();
  const [anchors, setAnchors] = useState<AccountAnchor[]>([]);
  const [statementInputs, setStatementInputs] = useState<StatementBalanceInputs | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [res, a, s] = await Promise.all([
        fetch("/api/sync-status", { cache: "no-store" }),
        getAccountAnchors().catch(() => [] as AccountAnchor[]),
        getStatementBalanceInputs().catch(() => null),
      ]);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Failed to load");
      setStatus(data as Status);
      setAnchors(a);
      setStatementInputs(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Stash's own count, ignoring the bank's figure — the same function every balance comes from. */
  const ownCount = useMemo(
    () => computeAccountBalances(allRows, allTransfers, anchors, activeAccounts, statementInputs, { bank: false }),
    [allRows, allTransfers, anchors, activeAccounts, statementInputs],
  );

  const email = status?.email;
  const emailTone: "ok" | "warn" | "bad" = !email
    ? "warn"
    : email.heartbeatError || email.heartbeatStale
      ? "bad"
      : email.needsALook > 0 || email.unknownAccount > 0
        ? "warn"
        : "ok";

  return (
    <DashboardLayout>
      <div className="space-y-5 max-w-3xl mx-auto">
        <div className="flex items-center gap-3 flex-wrap">
          <Link
            href="/settings"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white hover:bg-[#2d2d2d] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" /> Settings
          </Link>
          <h1 className="text-xl font-semibold text-white">Sync status</h1>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#353535] text-gray-200 text-sm hover:text-white hover:bg-[#404040] transition disabled:opacity-50"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            Refresh
          </button>
        </div>
        <p className="text-sm text-gray-400 -mt-2">
          What alert emails and the bank feed each caught over the last {status?.windowDays ?? 30} days, account by
          account.
        </p>

        {error && <p className="text-sm text-red-400">{error}</p>}
        {!status && loading && (
          <p className="text-sm text-gray-400 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading…
          </p>
        )}

        {status && email && (
          <>
            {/* The two systems themselves. */}
            <div className="grid gap-3 sm:grid-cols-2">
              <section className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 space-y-2">
                <h2 className="text-white font-medium flex items-center gap-2">
                  <Mail className="w-4 h-4 text-gray-400" /> Alert emails <Dot tone={emailTone} />
                </h2>
                <p className="text-sm text-gray-300">
                  {email.mode === "live"
                    ? "Live"
                    : email.mode === "off"
                      ? "Off (new alert emails are ignored and won't appear here)"
                      : "Shadow (records nothing yet)"}
                </p>
                <p className={`text-xs ${email.heartbeatStale ? "text-red-300" : "text-gray-400"}`}>
                  Gmail poller checked in {fmtWhen(email.lastHeartbeatAt)}
                  {email.heartbeatStale && " — it may have stopped. Open the Apps Script and check its trigger."}
                </p>
                {email.heartbeatError && <p className="text-xs text-red-300">Last error: {email.heartbeatError}</p>}
                <p className="text-xs text-gray-400">Last email {fmtWhen(email.lastEmailAt)}</p>
                {(email.needsALook > 0 || email.unknownAccount > 0) && (
                  <p className="text-xs text-amber-300/90">
                    {email.needsALook > 0 && `${plural(email.needsALook, "email")} couldn't be read. `}
                    {email.unknownAccount > 0 && `${plural(email.unknownAccount, "alert")} for an account Stash doesn't know. `}
                    <Link href="/settings/email-sync" className="text-[#50C878] hover:brightness-110">
                      Needs a look
                    </Link>
                  </p>
                )}
              </section>

              <section className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 space-y-2">
                <h2 className="text-white font-medium flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-gray-400" /> Bank feed (Plaid)
                  <Dot
                    tone={
                      !status.plaid.configured || status.plaid.connections.length === 0
                        ? "off"
                        : status.plaid.connections.some((c) => c.status !== "ok")
                          ? "bad"
                          : status.plaid.connections.some((c) => c.waiting > 0)
                            ? "warn"
                            : "ok"
                    }
                  />
                </h2>
                {status.plaid.connections.length === 0 ? (
                  <p className="text-sm text-gray-400">
                    No banks connected.{" "}
                    <Link href="/settings#bank-connections" className="text-[#50C878] hover:brightness-110">
                      Connect one
                    </Link>
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {status.plaid.connections.map((c) => (
                      <li key={c.id} className="text-sm">
                        <span className="text-gray-200">{c.institution ?? "Bank"}</span>
                        <span className="text-gray-500"> · {c.mode === "live" ? "Live" : "Shadow"}</span>
                        <span className="block text-xs text-gray-400">
                          {c.status === "login_required" ? (
                            <span className="text-red-300">Needs you to sign in again</span>
                          ) : c.status !== "ok" ? (
                            <span className="text-red-300">Error{c.statusDetail ? ` (${c.statusDetail})` : ""}</span>
                          ) : (
                            `Synced ${fmtWhen(c.lastSyncedAt)}`
                          )}
                          {c.waiting > 0 && (
                            <span className="text-amber-300/90"> · {plural(c.waiting, "line")} waiting for an account pick</span>
                          )}
                        </span>
                        {/* How fresh this bank can be: whether Plaid may check it on demand. */}
                        <span className="block text-xs text-gray-500">
                          {c.refreshUnsupported
                            ? "The bank doesn't allow on-demand checks: Plaid's own schedule only (a few times a day)."
                            : c.autoRefresh
                              ? `Checked every 15 min${c.refreshRequestedAt ? ` · last ${fmtWhen(c.refreshRequestedAt)}` : ""}`
                              : "Scheduled checks off"}
                          {c.bankUpdatedAt ? ` · Plaid last got data from the bank ${fmtWhen(c.bankUpdatedAt)}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            {/* Account by account. */}
            <section className="space-y-3">
              <h2 className="text-white font-medium">Accounts</h2>
              {status.accounts.map((a) => (
                <AccountCard key={a.id} account={a} ownCount={ownCount[a.id]} />
              ))}
            </section>

            {/* Everything as it arrives. */}
            <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
              <h2 className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark text-white font-medium">
                Latest activity
              </h2>
              {status.recent.length === 0 ? (
                <p className="px-4 py-3 text-sm text-gray-400">Nothing yet.</p>
              ) : (
                <ul className="divide-y divide-charcoal-dark">
                  {status.recent.map((r) => (
                    <li key={r.id} className="px-4 py-2.5 flex items-start gap-3 text-sm">
                      <span
                        className={`shrink-0 mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium uppercase tracking-wide ${
                          r.source === "plaid" ? "bg-sky-400/15 text-sky-300" : "bg-violet-400/15 text-violet-300"
                        }`}
                      >
                        {r.source === "plaid" ? "Bank" : "Email"}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-gray-200 truncate">
                          {r.merchantName ?? r.subject ?? "—"}
                          {r.amountCents !== null && <span className="text-gray-400"> · {fmtCents(r.amountCents)}</span>}
                        </span>
                        <span className="block text-xs text-gray-500 truncate">
                          {r.accountName ? `${r.accountName} · ` : ""}
                          {r.status === "shadow" ? `Shadow: would be ${statusLabel(r.wouldBe).toLowerCase()}` : statusLabel(r.status)}
                          {r.reason ? ` — ${reasonLabel(r.reason)}` : ""}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-gray-500">{fmtWhen(r.receivedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}

function AccountCard({ account: a, ownCount }: { account: AccountStatus; ownCount: number | undefined }) {
  const feeds = a.plaid.feeds;
  const bank = a.bankBalance;
  const c = a.coverage;
  // A brokerage's figure moves with the market and its activity is never
  // recorded (lib/plaid/sync.ts), so neither a gap with Stash's count nor a
  // quiet feed means anything is missing.
  const investment = bank?.type === "investment";
  const gap = bank && !investment && Number.isFinite(ownCount) ? Math.round(((ownCount as number) - bank.balance) * 100) / 100 : null;
  const hints: string[] = [];
  if (a.email.setUp && a.email.stats.total === 0) hints.push("Alert emails are set up, but none arrived in 30 days.");
  if (feeds.length > 0 && !a.email.setUp && !investment) hints.push("No alert emails for this account, so the bank feed (hours, not instant) is its only source.");
  if (feeds.some((f) => f.status === "ok") && a.plaid.stats.total === 0 && !investment) {
    const oldest = feeds.map((f) => f.startDate).sort()[0];
    if (oldest && Date.now() - Date.parse(`${oldest}T00:00:00Z`) > 3 * 86_400_000) hints.push("Connected, but no bank-feed lines in 30 days.");
  }
  if (c.emailUnconfirmed > 0) {
    hints.push(
      `${plural(c.emailUnconfirmed, "alert")} from 5+ days ago the bank never posted: a cancelled hold, something recorded twice, or a line the feed missed. Check them in Reconcile.`,
    );
  }

  return (
    <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-white font-medium">{a.name}</h3>
        {bank && (
          <p className="text-xs text-gray-400">
            Bank says <span className="text-gray-100 tabular-nums">{fmtMoney(bank.balance)}</span>
            {bank.stale && <span className="text-amber-300/90"> (from {new Date(bank.asOf).toLocaleDateString()})</span>}
            {Number.isFinite(ownCount) && !investment && (
              <>
                {" "}
                · Stash&apos;s count <span className="text-gray-100 tabular-nums">{fmtMoney(ownCount as number)}</span>
                {gap !== null && Math.abs(gap) >= 0.01 ? (
                  <span className="text-amber-300/90"> · {fmtMoney(Math.abs(gap))} off</span>
                ) : (
                  <span className="text-[#50C878]"> · match</span>
                )}
              </>
            )}
          </p>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 text-sm">
        <div className="space-y-0.5">
          <p className="flex items-center gap-2 text-gray-200">
            <Dot tone={!a.email.setUp ? "off" : a.email.stats.total > 0 ? (a.email.stats.problem > 0 ? "warn" : "ok") : "warn"} />
            Email{a.email.source ? ` · ${a.email.source}` : ""}
          </p>
          <p className="text-xs text-gray-400">
            {!a.email.setUp ? "Not set up" : `${statsLine(a.email.stats, "email")}. Last ${fmtWhen(a.email.stats.lastAt)}.`}
          </p>
        </div>
        <div className="space-y-0.5">
          <p className="flex items-center gap-2 text-gray-200">
            <Dot
              tone={
                feeds.length === 0
                  ? "off"
                  : feeds.some((f) => f.status !== "ok")
                    ? "bad"
                    : a.plaid.stats.waiting > 0
                      ? "warn"
                      : "ok"
              }
            />
            Bank feed
            {feeds.length > 0 &&
              ` · ${feeds.map((f) => `${f.institution ?? "Bank"}${f.mask ? ` ••${f.mask}` : ""}${f.mode === "live" ? "" : " (shadow)"}`).join(", ")}`}
          </p>
          <p className="text-xs text-gray-400">
            {feeds.length === 0
              ? "Not connected"
              : feeds.some((f) => f.status === "login_required")
                ? "Needs you to sign in again (Settings → Bank connections)."
                : `${statsLine(a.plaid.stats, "plaid")}. Last ${fmtWhen(a.plaid.stats.lastAt)}.`}
          </p>
        </div>
      </div>

      {(c.both + c.emailOnly + c.plaidOnly + c.handConfirmed > 0) && (
        <div className="flex flex-wrap gap-1.5 text-xs">
          <Chip tone="ok" label="Both saw it" n={c.both} />
          <Chip tone="plain" label="Email only" n={c.emailOnly} />
          <Chip tone="sky" label="Bank feed only (email missed)" n={c.plaidOnly} />
          <Chip tone="plain" label="Your entries the bank confirmed" n={c.handConfirmed} />
        </div>
      )}

      {hints.length > 0 && (
        <ul className="space-y-1">
          {hints.map((h) => (
            <li key={h} className="flex items-start gap-2 text-xs text-amber-200/90">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden /> {h}
            </li>
          ))}
        </ul>
      )}
      {hints.length === 0 && a.email.setUp && feeds.length > 0 && c.both > 0 && (
        <p className="flex items-center gap-2 text-xs text-[#50C878]">
          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden /> Both sources are reporting and agree.
        </p>
      )}
    </div>
  );
}

function Chip({ label, n, tone }: { label: string; n: number; tone: "ok" | "sky" | "plain" }) {
  if (n === 0) return null;
  const cls =
    tone === "ok"
      ? "border-[#50C878]/40 text-[#50C878]"
      : tone === "sky"
        ? "border-sky-400/40 text-sky-300"
        : "border-charcoal-dark text-gray-300";
  return (
    <span className={`px-2 py-0.5 rounded-full border ${cls}`}>
      {label}: <span className="tabular-nums">{n}</span>
    </span>
  );
}
