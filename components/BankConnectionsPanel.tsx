"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { AlertTriangle, KeyRound, Landmark, Loader2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useAccounts } from "@/contexts/AccountsContext";
import { useRefresh } from "@/contexts/RefreshContext";
import CopyValue from "@/components/CopyValue";
import { isDemo } from "@/lib/demo";
import { clearPendingLink, openPlaidLink, savePendingLink } from "@/lib/plaidLink";
import { PLAID_USE_CASE } from "@/lib/plaidSignup";
import { stashAlert, stashConfirm } from "@/components/StashDialog";

type FeedAccount = {
  accountId: string;
  name: string;
  mask: string | null;
  type: string | null;
  subtype: string | null;
  financialAccountId: string | null;
  skip: boolean;
  waiting: number;
};
type FeedItem = {
  id: string;
  institutionName: string;
  mode: "shadow" | "live";
  status: "ok" | "login_required" | "error";
  statusDetail: string | null;
  startDate: string;
  lastSyncedAt: string | null;
  connectedByName: string | null;
  connectorInScope: boolean;
  usesOwnKeys: boolean;
  /** Stash asks Plaid to check this bank every 15 minutes and on app open. */
  autoRefresh: boolean;
  refreshRequestedAt: string | null;
  /** The bank refuses on-demand checks (Capital One credit cards). */
  refreshUnsupported: boolean;
  /** When Plaid last got data from the bank itself. */
  bankUpdatedAt: string | null;
  /** A brokerage's holdings (lib/plaid/holdings.ts); null = never fetched. */
  holdingsStatus: "ok" | "not_ready" | "consent_required" | "unavailable" | "login_required" | "error" | null;
  holdingsDetail: string | null;
  holdingsSyncedAt: string | null;
  /** False for a brokerage connected for investments only: no lines, no 15-minute check. */
  readsTransactions: boolean;
  counts: Record<string, number>;
  accounts: FeedAccount[];
};
type Access = {
  /** This scope's own Plaid keys, if it saved some (never the secret). */
  own: { clientIdHint: string; env: string; updatedAt: string } | null;
  /** May use this Stash's own Plaid account (PLAID_ALLOWED_EMAILS). */
  deploymentAllowed: boolean;
  canConnect: boolean;
};
type FeedState = {
  configured: boolean;
  access?: Access;
  /** PLAID_REDIRECT_URI: what Stash sends Plaid, so exactly what to allow there. */
  redirectUri?: string | null;
  items: FeedItem[];
};

const SKIP = "__skip__";
const NEW = "__new__";

/**
 * An investment account (a brokerage's Roth IRA, HSA, …): its value and
 * holdings show on Net Worth whether or not it feeds a Stash account, and its
 * activity never reaches the budget (lib/plaid/sync.ts skips its lines).
 */
const isInvestment = (a: FeedAccount) => a.type === "investment";

/** Not yet fed into Stash: no account picked and not "Don't import". Investment accounts never wait. */
const undecided = (a: FeedAccount) => !a.skip && !a.financialAccountId && !isInvestment(a);

function bankAccountLabel(a: FeedAccount): string {
  return a.mask ? `${a.name} ••${a.mask}` : a.name;
}

function ago(iso: string | null): string {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function money(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function countLine(c: Record<string, number>): string {
  const parts: string[] = [];
  if (c.shadow) parts.push(`${c.shadow} read in shadow`);
  if (c.created) parts.push(`${c.created} added`);
  const recorded = (c.duplicate ?? 0) + (c.linked ?? 0) + (c.followup ?? 0);
  if (recorded) parts.push(`${recorded} already recorded`);
  if (c.ambiguous) parts.push(`${c.ambiguous} to pick`);
  if (c.unparsed) parts.push(`${c.unparsed} couldn't read`);
  if (c.received) parts.push(`${c.received} waiting`);
  return parts.length ? `Last 30 days: ${parts.join(" · ")}` : "No lines yet — the first ones usually arrive within a few minutes to a day.";
}

/** A brokerage's holdings state, in words (lib/plaid/holdings.ts). Null when there's nothing to say. */
function holdingsText(status: FeedItem["holdingsStatus"] | "skipped" | undefined, bank: string, detail?: string | null): string | null {
  switch (status) {
    case "ok":
      return "Holdings updated.";
    case "not_ready":
      return `Plaid is still gathering ${bank}'s holdings; they usually arrive within minutes.`;
    case "consent_required":
      return `${bank} hasn't shared holdings with Stash yet. Press Allow holdings to share them.`;
    case "unavailable":
      return `Plaid doesn't offer holdings for this connection${detail ? ` (${detail})` : ""}. Balances still update.`;
    case "login_required":
      return `${bank} needs you to sign in again before Stash can read holdings.`;
    case "error":
      return `Couldn't read holdings${detail ? ` (${detail})` : ""}. Stash tries again on its own.`;
    default:
      return null;
  }
}

/**
 * Settings → Bank connections (docs/plaid-setup.md). Connect a bank through
 * Plaid; every POSTED line runs through the email pipeline's "already
 * recorded?" check, so only what's missing is added.
 *
 * Scope-wide, like accounts: both people in a household see and manage every
 * connection. Each starts in Shadow, as email sync did.
 */
export default function BankConnectionsPanel() {
  const { data: session } = useSession();
  const userId = session?.user?.id ?? "";
  const { activeAccounts } = useAccounts();
  const { triggerRefresh } = useRefresh();
  const [state, setState] = useState<FeedState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/plaid", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Couldn't load bank connections");
      setState(data as FeedState);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load bank connections");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // What each bank says its balances are (fetched from Plaid, never stored),
  // to compare with Stash's on the dashboard.
  const [bankBalances, setBankBalances] = useState<Record<string, { current: number | null; available: number | null }>>({});
  const itemCount = state?.items.length ?? 0;
  useEffect(() => {
    if (itemCount === 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/plaid/balances", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setBankBalances(data.balances ?? {});
      } catch {
        // A comparison aid only.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemCount]);

  const run = useCallback(
    async (key: string, fn: () => Promise<string | void>) => {
      setBusy(key);
      setError("");
      setMessage("");
      try {
        const done = await fn();
        if (done) setMessage(done);
        await load();
        triggerRefresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Something went wrong");
      } finally {
        setBusy(null);
      }
    },
    [load, triggerRefresh],
  );

  async function post(url: string, body?: unknown, method = "POST") {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  /**
   * New connection (no itemId) — a bank, or with `brokerage` a brokerage for
   * investments only — signing in again to one (itemId), or with
   * `investments` asking a connection to share its holdings too.
   */
  const connect = (itemId: string | null, opts: { investments?: boolean; brokerage?: boolean } = {}) =>
    run(itemId ? `reconnect:${itemId}` : opts.brokerage ? "connect:brokerage" : "connect", async () => {
      const { linkToken } = await post(
        "/api/plaid/link-token",
        itemId ? { itemId, ...(opts.investments ? { investments: true } : {}) } : opts.brokerage ? { kind: "brokerage" } : {},
      );
      // Kept for the round trip if the bank signs in on its own site.
      savePendingLink({ userId, linkToken, itemId });
      const result = await openPlaidLink({ linkToken });
      clearPendingLink();
      if ("exited" in result) {
        if (result.message) throw new Error(result.message);
        return;
      }
      if (itemId) {
        const r = await post(`/api/plaid/items/${itemId}/sync`);
        if (opts.investments) {
          return r.holdings === "ok"
            ? "Holdings shared. They're on Net Worth now."
            : "Holdings allowed. Plaid can take a few minutes to gather them; they'll appear on Net Worth.";
        }
        return "Signed in again.";
      }
      const done = await post("/api/plaid/exchange", { publicToken: result.publicToken });
      const bank = done.institutionName ?? "Bank";
      if (opts.brokerage) {
        return `${bank} connected. Its accounts and holdings are on Net Worth now; nothing from it reaches your budget.`;
      }
      return activeAccounts.length === 0
        ? `${bank} connected. Press Add to Stash below to bring its accounts in.`
        : `${bank} connected. For each of its accounts below, pick the Stash account it feeds, or add it to Stash as a new one.`;
    });

  const setMode = async (item: FeedItem, mode: "shadow" | "live") => {
    if (mode === item.mode) return;
    if (
      mode === "live" &&
      !await stashConfirm(
        `Switch ${item.institutionName} to LIVE?\n\nIts posted lines will start adding real transactions — only ones nothing in Stash already shows. ` +
          "Check the shadow report first.\n\nLines read during shadow stay shadow; nothing is backfilled.",
      )
    ) {
      return;
    }
    void run(`mode:${item.id}`, async () => {
      await post(`/api/plaid/items/${item.id}`, { mode }, "PATCH");
    });
  };

  const syncNow = (item: FeedItem) =>
    run(`sync:${item.id}`, async () => {
      const r = await post(`/api/plaid/items/${item.id}/sync`);
      if (r.status === "busy") return "A sync is already running — try again in a minute.";
      if (r.status === "login_required") throw new Error(`${item.institutionName} needs you to sign in again.`);
      const holdings = holdingsText(r.holdings, item.institutionName);
      // A brokerage alone has no lines to report — only its holdings.
      if (item.accounts.length > 0 && item.accounts.every(isInvestment)) return holdings ?? "Balances updated.";
      const now =
        (r.stored ? `${r.stored} new line${r.stored === 1 ? "" : "s"} from ${item.institutionName}.` : `Nothing new from ${item.institutionName} yet.`) +
        (r.cancelled ? ` ${r.cancelled} cancelled pending charge${r.cancelled === 1 ? "" : "s"} removed.` : "");
      if (r.refreshUnsupported) {
        return `${now} ${item.institutionName} doesn't let Plaid check it on demand, so Plaid checks it on its own schedule (a few times a day).`;
      }
      const done = r.refreshed ? `${now} Plaid is also checking the bank now; anything it finds arrives in a few minutes.` : now;
      return holdings ? `${done} ${holdings}` : done;
    });

  const setAutoRefresh = (item: FeedItem, on: boolean) =>
    run(`auto:${item.id}`, async () => {
      await post(`/api/plaid/items/${item.id}`, { autoRefresh: on }, "PATCH");
    });

  const remove = async (item: FeedItem) => {
    if (
      !await stashConfirm(
        `Disconnect ${item.institutionName}?\n\nPlaid stops reading it. Transactions it already added stay. ` +
          "Reconnecting later counts as a new connection on Plaid's Trial plan (10 in total).",
      )
    ) {
      return;
    }
    void run(`remove:${item.id}`, async () => {
      await post(`/api/plaid/items/${item.id}`, undefined, "DELETE");
      return `${item.institutionName} disconnected.`;
    });
  };

  /**
   * "Add to Stash": a NEW Stash account per bank account, named after it and
   * of the matching kind (lib/plaid/newAccount.ts). One request each, in
   * order, so the names come out unique and the first becomes the default.
   */
  const addToStash = async (item: FeedItem, accounts: FeedAccount[]) => {
    if (accounts.length === 0) return;
    if (
      accounts.length > 1 &&
      activeAccounts.length > 0 &&
      !await stashConfirm(
        `Add these ${accounts.length} accounts to Stash as new accounts?\n\n${accounts.map(bankAccountLabel).join("\n")}\n\n` +
          "If one of them is already in Stash (say, a checking account you set up for Reconcile or email alerts), " +
          "pick it from that account's list instead — otherwise its transactions would be split across two accounts.",
      )
    ) {
      return;
    }
    void run(accounts.length === 1 ? `add:${accounts[0].accountId}` : `addAll:${item.id}`, async () => {
      const names: string[] = [];
      let handled = 0;
      for (const a of accounts) {
        const r = await post(`/api/plaid/accounts/${encodeURIComponent(a.accountId)}`, { createAccount: true }, "PATCH");
        if (r.account?.name) names.push(r.account.name);
        if (typeof r.processed === "number") handled += r.processed;
      }
      return (
        `Added to Stash: ${names.join(", ")}.` +
        (handled > 0 ? ` ${handled} waiting line${handled === 1 ? "" : "s"} handled.` : "") +
        " Rename any of them with the pencil."
      );
    });
  };

  /** The name is only a label — every row keys on the account's id — so renaming is always safe. */
  const rename = (financialAccountId: string) => {
    const current = activeAccounts.find((fa) => fa.id === financialAccountId)?.name ?? "";
    const next = window
      .prompt("Rename this account. The new name shows everywhere in Stash, including the iOS Shortcut.", current)
      ?.trim();
    if (!next || next === current) return;
    void run(`rename:${financialAccountId}`, async () => {
      await post(`/api/accounts/${financialAccountId}`, { name: next }, "PATCH");
      return `Renamed to ${next}.`;
    });
  };

  const pick = (account: FeedAccount, value: string, item: FeedItem) => {
    if (value === NEW) {
      addToStash(item, [account]);
      return;
    }
    void run(`pick:${account.accountId}`, async () => {
      const body = value === SKIP ? { skip: true } : { financialAccountId: value || null };
      const r = await post(`/api/plaid/accounts/${encodeURIComponent(account.accountId)}`, body, "PATCH");
      if (r.processed === "busy") return "Saved. A sync is running; its waiting lines are handled on the next one.";
      if (typeof r.processed === "number" && r.processed > 0) return `Saved, and ${r.processed} waiting line${r.processed === 1 ? "" : "s"} handled.`;
    });
  };

  if (!state && !error) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Loading…
      </div>
    );
  }

  if (state && !state.configured) {
    if (isDemo()) {
      return (
        <p className="text-sm text-gray-400">
          Connecting a bank is turned off in the demo. In a real Stash, each bank&apos;s posted transactions arrive
          here through Plaid and fill in what alert emails miss.
        </p>
      );
    }
    return (
      <p className="text-sm text-gray-400">
        Bank connections aren&apos;t set up on this deployment yet. The Plaid keys go in the server&apos;s environment —
        see <span className="text-gray-200">docs/plaid-setup.md</span>.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400">
        Brings in every transaction, including the ones no alert email covers — usually within hours, while still
        pending, then updated when it posts. Each is checked against what Stash already has, so a purchase an alert or
        you already recorded isn&apos;t added twice.{" "}
        <Link href="/guide/bank-feed" className="text-[#50C878] hover:brightness-110">
          Step-by-step setup guide
        </Link>
      </p>

      {state?.access && (
        <OwnKeys
          access={state.access}
          redirectUri={state.redirectUri ?? null}
          hasOwnKeyConnections={state.items.some((i) => i.usesOwnKeys)}
          disabled={busy !== null}
          onSave={(body) =>
            run("keys", async () => {
              await post("/api/plaid/credentials", body, "PUT");
              return "Plaid keys saved. You can connect a bank now.";
            })
          }
          onRemove={() =>
            run("keys", async () => {
              await post("/api/plaid/credentials", undefined, "DELETE");
              return "Your Plaid keys were removed.";
            })
          }
        />
      )}

      {state?.items.map((item) => {
        const investmentAccounts = item.accounts.filter(isInvestment);
        // A brokerage alone: no lines, no shadow — values and holdings only.
        const allInvestment = item.accounts.length > 0 && investmentAccounts.length === item.accounts.length;
        return (
        <div key={item.id} className="rounded-lg border border-charcoal-dark bg-[#2C2C2C] p-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Landmark className="w-4 h-4 text-gray-400 shrink-0" aria-hidden />
              <span className="text-white font-medium truncate">{item.institutionName}</span>
            </div>
            {!allInvestment && (
            <div className="flex rounded-lg overflow-hidden border border-charcoal-dark text-xs">
              {(["shadow", "live"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(item, m)}
                  disabled={busy !== null}
                  className={`px-3 py-1 ${item.mode === m ? "bg-[#50C878] text-black font-medium" : "bg-[#252525] text-gray-300 hover:text-white"}`}
                >
                  {m === "shadow" ? "Shadow" : "Live"}
                </button>
              ))}
            </div>
            )}
          </div>

          {item.status !== "ok" && (
            <div className="flex flex-wrap items-center gap-2 rounded-md bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-sm text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden />
              <span className="flex-1">
                {item.status === "login_required"
                  ? `${item.institutionName} needs you to sign in again before Stash can read it.`
                  : `The last sync failed${item.statusDetail ? ` (${item.statusDetail})` : ""}. It retries on its own.`}
              </span>
              {item.status === "login_required" && (
                <button
                  type="button"
                  onClick={() => connect(item.id)}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-md bg-amber-400 text-black text-xs font-medium"
                >
                  Sign in again
                </button>
              )}
            </div>
          )}
          {!item.connectorInScope && (
            <p className="text-xs text-amber-300">
              The person who connected this bank no longer shares this Stash, so it has stopped syncing. Disconnect it.
            </p>
          )}

          {allInvestment ? (
            <p className="text-xs text-gray-400">
              Investment accounts: their values and holdings show on{" "}
              <Link href="/net-worth" className="text-[#50C878] hover:brightness-110">
                Net Worth
              </Link>
              , and nothing they do touches your budget. Synced {ago(item.lastSyncedAt)}
              {item.connectedByName ? ` · connected by ${item.connectedByName}` : ""}
            </p>
          ) : (
            <>
              <p className="text-xs text-gray-400">
                {item.mode === "shadow"
                  ? "Shadow: lines are read and checked, but nothing is added. Compare the shadow report with what you log."
                  : "Live: lines nothing in Stash already shows are added — and asked about in To categorize."}{" "}
                Lines that posted from {item.startDate} on · synced {ago(item.lastSyncedAt)}
                {item.connectedByName ? ` · connected by ${item.connectedByName}` : ""}
              </p>
              <p className="text-xs text-gray-500">{countLine(item.counts)}</p>
            </>
          )}

          {/* A brokerage's holdings (lib/plaid/holdings.ts). */}
          {investmentAccounts.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className={`flex-1 min-w-[12rem] ${item.holdingsStatus && item.holdingsStatus !== "ok" ? "text-amber-200" : "text-gray-400"}`}>
                {item.holdingsStatus === "ok"
                  ? `Holdings updated ${ago(item.holdingsSyncedAt)}. Plaid refreshes them after each market day.`
                  : (holdingsText(item.holdingsStatus, item.institutionName, item.holdingsDetail) ??
                    "Holdings haven't been read yet. They arrive within the hour, or press Sync now.")}
              </span>
              {item.holdingsStatus === "consent_required" && (
                <button
                  type="button"
                  onClick={() => connect(item.id, { investments: true })}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-md bg-amber-400 text-black text-xs font-medium"
                >
                  Allow holdings
                </button>
              )}
            </div>
          )}
          {investmentAccounts.some((a) => !a.skip && !a.financialAccountId) && (
            <p className="text-xs text-gray-500">
              Already track this money as a Stash account (say, one you log transfers into)? Pick it for each of these
              accounts below: its balance becomes their total, counted once on Net Worth. Left as Net Worth only, they
              are added to Net Worth on their own.
            </p>
          )}

          {/* Checking the bank on a schedule (lib/plaid/refresh.ts). Nothing to check for a brokerage-only connection. */}
          {item.readsTransactions && (
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-sm text-gray-200">
              <input
                type="checkbox"
                checked={item.autoRefresh}
                disabled={busy !== null}
                onChange={(e) => void setAutoRefresh(item, e.target.checked)}
                className="accent-[#50C878]"
              />
              Check the bank every 15 minutes
            </label>
            <p className="text-xs text-gray-500 pl-6">
              {item.refreshUnsupported
                ? `${item.institutionName} doesn't let Plaid check it on demand, so Plaid checks it on its own schedule (a few times a day).`
                : item.autoRefresh
                  ? `Plaid is asked to check now and then, and whenever Stash is opened${item.refreshRequestedAt ? ` · last asked ${ago(item.refreshRequestedAt)}` : ""}.`
                  : "Off: Plaid checks on its own schedule (a few times a day). Turn this off only if your Plaid plan bills each check."}
              {item.bankUpdatedAt ? ` Plaid last got data from the bank ${ago(item.bankUpdatedAt)}.` : ""}
            </p>
          </div>
          )}

          <div className="space-y-2">
            {item.accounts.map((a) => {
              const value = a.skip ? SKIP : (a.financialAccountId ?? "");
              const linkedLive = !!a.financialAccountId && activeAccounts.some((fa) => fa.id === a.financialAccountId);
              return (
                <div key={a.accountId} className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-gray-200 min-w-0 flex-1 truncate">
                    {a.name}
                    {a.mask ? <span className="text-gray-500"> ••{a.mask}</span> : null}
                    {a.waiting > 0 && <span className="ml-2 text-xs text-amber-300">{a.waiting} waiting</span>}
                    {bankBalances[a.accountId]?.current != null && (
                      <span className="block text-xs text-gray-500">
                        {a.type === "credit" ? "Bank says owed " : "Bank says "}
                        {money(bankBalances[a.accountId].current as number)}
                        {bankBalances[a.accountId].available != null &&
                        a.type !== "credit" &&
                        bankBalances[a.accountId].available !== bankBalances[a.accountId].current
                          ? ` · ${money(bankBalances[a.accountId].available as number)} available`
                          : ""}
                      </span>
                    )}
                  </span>
                  <select
                    value={value}
                    onChange={(e) => pick(a, e.target.value, item)}
                    disabled={busy !== null}
                    aria-label={`Stash account for ${a.name}`}
                    className="bg-[#1A1A1A] border border-charcoal-dark rounded-md px-2 py-1 text-sm text-gray-200 max-w-[14rem]"
                  >
                    <option value="">{isInvestment(a) ? "Net Worth only" : "Choose a Stash account…"}</option>
                    {activeAccounts.map((fa) => (
                      <option key={fa.id} value={fa.id}>
                        {fa.name}
                      </option>
                    ))}
                    <option value={NEW}>+ Add to Stash as a new account</option>
                    <option value={SKIP}>Don&apos;t import</option>
                  </select>
                  {linkedLive && (
                    <button
                      type="button"
                      onClick={() => rename(a.financialAccountId as string)}
                      disabled={busy !== null}
                      title="Rename this Stash account"
                      aria-label={`Rename the Stash account ${a.name} feeds`}
                      className="p-1.5 rounded-md text-gray-400 hover:text-white hover:bg-[#252525]"
                    >
                      <Pencil className="w-4 h-4" aria-hidden />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {item.accounts.some(undecided) && (
            <div className="flex flex-wrap items-center gap-2 rounded-md bg-[#50C878]/10 border border-[#50C878]/30 px-3 py-2">
              <span className="flex-1 min-w-[12rem] text-sm text-gray-200">
                {item.accounts.filter(undecided).length === 1
                  ? "1 account isn't in Stash yet."
                  : `${item.accounts.filter(undecided).length} accounts aren't in Stash yet.`}{" "}
                <span className="text-gray-400">
                  {activeAccounts.length === 0
                    ? "Add them, then rename any you like."
                    : "Already have one in Stash? Pick it from its list instead."}
                </span>
              </span>
              <button
                type="button"
                onClick={() => addToStash(item, item.accounts.filter(undecided))}
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#50C878] text-black text-sm font-medium hover:brightness-110 disabled:opacity-60"
              >
                {busy === `addAll:${item.id}` || item.accounts.some((a) => busy === `add:${a.accountId}`) ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden />
                ) : (
                  <Plus className="w-4 h-4" aria-hidden />
                )}
                {item.accounts.filter(undecided).length === 1 ? "Add to Stash" : "Add all to Stash"}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => syncNow(item)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white"
            >
              {busy === `sync:${item.id}` ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <RefreshCw className="w-4 h-4" aria-hidden />}
              Sync now
            </button>
            {item.mode === "shadow" && !allInvestment && (
              <Link href="/settings/email-sync" className="text-sm text-[#50C878] hover:brightness-110">
                Shadow report →
              </Link>
            )}
            <button
              type="button"
              onClick={() => remove(item)}
              disabled={busy !== null}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-gray-400 text-sm hover:text-red-300"
            >
              <Trash2 className="w-4 h-4" aria-hidden />
              Disconnect
            </button>
          </div>
        </div>
        );
      })}

      {state?.access?.canConnect && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => connect(null)}
            disabled={busy !== null || !userId}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#50C878] text-black text-sm font-medium hover:brightness-110 disabled:opacity-60"
          >
            {busy === "connect" ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <Plus className="w-4 h-4" aria-hidden />}
            Connect a bank
          </button>{" "}
          <button
            type="button"
            onClick={() => connect(null, { brokerage: true })}
            disabled={busy !== null || !userId}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm font-medium hover:text-white disabled:opacity-60"
          >
            {busy === "connect:brokerage" ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <Plus className="w-4 h-4" aria-hidden />}
            Connect a brokerage
          </button>
          <p className="text-xs text-gray-500">
            <strong className="text-gray-400">Connect a brokerage</strong> is for investment accounts — Robinhood,
            Schwab, Vanguard and the like — that Plaid only shares holdings for. They show on Net Worth with their
            holdings, and never touch your budget. A brokerage that also lists under Connect a bank (Fidelity) works
            either way. Each connection is one of your Plaid plan&apos;s.
          </p>
          <p className="text-xs text-gray-500">
            Use a computer&apos;s browser for this, not the Home Screen app: some banks sign you in on their own site, and
            the installed app can&apos;t receive the return trip. Your bank password goes to Plaid and your bank, never to
            Stash.
          </p>
        </div>
      )}

      {message && <p className="text-sm text-[#50C878]">{message}</p>}
      {error && <p className="text-sm text-red-300">{error}</p>}
    </div>
  );
}

/**
 * Bring-your-own Plaid keys. This Stash's own Plaid account serves only the
 * people its operator allowed (its Trial plan has 10 connections in total), so
 * anyone else connects with a free Plaid account of their own.
 */
function OwnKeys({
  access,
  redirectUri,
  hasOwnKeyConnections,
  disabled,
  onSave,
  onRemove,
}: {
  access: Access;
  /** What Stash sends Plaid; null when the deployment has none set. */
  redirectUri: string | null;
  hasOwnKeyConnections: boolean;
  disabled: boolean;
  onSave: (body: { clientId: string; secret: string; env: "production" | "sandbox" }) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [env, setEnv] = useState<"production" | "sandbox">("production");
  // A bank returns to the redirect URI's host. Signed in on another host for
  // the same deployment (a vercel.app address vs. the custom domain), the
  // session isn't there and the return trip fails. Read after mount: the
  // server render has no origin.
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const redirectHost = (() => {
    try {
      return redirectUri ? new URL(redirectUri).origin : "";
    } catch {
      return "";
    }
  })();
  const otherHost = origin !== "" && redirectHost !== "" && redirectHost !== origin;

  // Saved (or replaced): close the form and drop the secret from memory.
  const savedAt = access.own?.updatedAt ?? null;
  useEffect(() => {
    setEditing(false);
    setSecret("");
  }, [savedAt]);

  // The operator's own household: nothing to set up.
  if (access.deploymentAllowed && !access.own && !editing) {
    return <p className="text-xs text-gray-500">Connecting through this Stash&apos;s own Plaid account.</p>;
  }

  if (access.own && !editing) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <KeyRound className="w-4 h-4 shrink-0" aria-hidden />
        <span className="flex-1">
          Using your own Plaid keys (client {access.own.clientIdHint}
          {access.own.env === "sandbox" ? ", Sandbox" : ""}).
        </span>
        <button type="button" onClick={() => setEditing(true)} disabled={disabled} className="text-[#50C878] hover:brightness-110">
          Replace
        </button>
        <button
          type="button"
          onClick={async () => {
            if (hasOwnKeyConnections) {
              await stashAlert("Disconnect the banks connected with these keys first.");
              return;
            }
            if (await stashConfirm("Remove your Plaid keys from this Stash?")) onRemove();
          }}
          disabled={disabled}
          className="text-gray-400 hover:text-red-300"
        >
          Remove
        </button>
      </div>
    );
  }

  const plaidButton =
    "inline-flex items-center px-2.5 py-1 rounded-md bg-[#50C878] text-black text-xs font-medium hover:brightness-110";

  return (
    <div className="rounded-lg border border-charcoal-dark bg-[#2C2C2C] p-3 space-y-3 text-sm">
      {!access.own && (
        <p className="text-gray-300">
          Bank connections on this Stash use a Plaid account. To connect your banks, use a free Plaid account of your own
          — it takes about 15 minutes, plus Plaid&apos;s approval.{" "}
          <Link href="/guide/bank-feed" className="text-[#50C878] hover:brightness-110">
            Full guide
          </Link>
        </p>
      )}
      <ol className="list-decimal pl-5 space-y-2 text-gray-300">
        <li className="space-y-1">
          <span className="block">
            <a href="https://dashboard.plaid.com/signup" target="_blank" rel="noreferrer" className={plaidButton}>
              Create a Plaid account
            </a>{" "}
            and verify your email.
          </span>
          <span className="block text-gray-400">
            How you&apos;ll use Plaid: <strong className="text-gray-200">Personal</strong> (not App user, which gives no
            keys). Team name: anything you&apos;ll recognize, such as &quot;Jordan&apos;s Personal Finances&quot;; only
            you see it.
          </span>
        </li>
        <li className="space-y-1">
          <span className="block">
            <a href="https://dashboard.plaid.com/trial-plan" target="_blank" rel="noreferrer" className={plaidButton}>
              Apply for the free Trial
            </a>{" "}
            once you&apos;re signed in to Plaid: real bank data, up to 10 bank connections.
          </span>
          <span className="block text-gray-400">
            For the link it asks for (website, GitHub, LinkedIn or project), give this Stash&apos;s address, or your own
            LinkedIn:
          </span>
          <CopyValue path="" />
          <span className="block text-gray-400">If it asks what you&apos;re building:</span>
          <CopyValue text={PLAID_USE_CASE} />
          <span className="block text-gray-400">
            Products, if it asks: Transactions. Most applications are approved right after Plaid checks your identity;
            otherwise Plaid emails you within 2–3 business days.
          </span>
        </li>
        <li className="space-y-1">
          <span className="block">
            In{" "}
            <a href="https://dashboard.plaid.com/developers/api" target="_blank" rel="noreferrer" className="text-[#50C878] hover:brightness-110">
              Developers → API
            </a>
            , under <strong>Allowed redirect URIs</strong>, add exactly this and press <strong>Save</strong>:
          </span>
          {redirectUri ? <CopyValue text={redirectUri} /> : <CopyValue path="/plaid/oauth" />}
          {otherHost && (
            <span className="block text-xs text-amber-300">
              You&apos;re on {origin}, but banks return you to {redirectHost}. Open Stash at {redirectHost} and sign in
              there before you connect a bank.
            </span>
          )}
        </li>
        <li>
          In{" "}
          <a href="https://dashboard.plaid.com/developers/keys" target="_blank" rel="noreferrer" className="text-[#50C878] hover:brightness-110">
            Developers → Keys
          </a>
          , copy your <strong>client ID</strong> and your <strong>Production</strong> secret and paste them below.
        </li>
      </ol>

      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ clientId, secret, env });
        }}
      >
        <input
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="Client ID"
          autoComplete="off"
          spellCheck={false}
          className="w-full bg-[#1A1A1A] border border-charcoal-dark rounded-md px-2 py-1.5 text-gray-200"
        />
        <input
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder="Secret"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          className="w-full bg-[#1A1A1A] border border-charcoal-dark rounded-md px-2 py-1.5 text-gray-200"
        />
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={env}
            onChange={(e) => setEnv(e.target.value === "sandbox" ? "sandbox" : "production")}
            aria-label="Plaid environment"
            className="bg-[#1A1A1A] border border-charcoal-dark rounded-md px-2 py-1.5 text-gray-200"
          >
            <option value="production">Production (real banks)</option>
            <option value="sandbox">Sandbox (Plaid&apos;s test bank)</option>
          </select>
          <button
            type="submit"
            disabled={disabled || !clientId.trim() || !secret.trim()}
            className="px-3 py-1.5 rounded-lg bg-[#50C878] text-black font-medium hover:brightness-110 disabled:opacity-60"
          >
            Check and save
          </button>
          {editing && (
            <button type="button" onClick={() => setEditing(false)} className="px-3 py-1.5 text-gray-400 hover:text-white">
              Cancel
            </button>
          )}
        </div>
      </form>
      <p className="text-xs text-gray-500">
        Stash checks the keys with Plaid, then stores the secret encrypted on this Stash&apos;s server; it is never shown
        again. Whoever runs this server could technically decrypt it, so only add keys if you trust them. Your connections
        count against your Plaid plan, not anyone else&apos;s.
      </p>
    </div>
  );
}
