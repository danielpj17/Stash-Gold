"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { AlertTriangle, KeyRound, Landmark, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useAccounts } from "@/contexts/AccountsContext";
import { useRefresh } from "@/contexts/RefreshContext";
import { clearPendingLink, openPlaidLink, savePendingLink } from "@/lib/plaidLink";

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
type FeedState = { configured: boolean; access?: Access; items: FeedItem[] };

const SKIP = "__skip__";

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

  /** New connection (no itemId) or signing in again to one (itemId). */
  const connect = (itemId: string | null) =>
    run(itemId ? `reconnect:${itemId}` : "connect", async () => {
      const { linkToken } = await post("/api/plaid/link-token", itemId ? { itemId } : {});
      // Kept for the round trip if the bank signs in on its own site.
      savePendingLink({ userId, linkToken, itemId });
      const result = await openPlaidLink({ linkToken });
      clearPendingLink();
      if ("exited" in result) {
        if (result.message) throw new Error(result.message);
        return;
      }
      if (itemId) {
        await post(`/api/plaid/items/${itemId}/sync`);
        return "Signed in again.";
      }
      const done = await post("/api/plaid/exchange", { publicToken: result.publicToken });
      return `${done.institutionName ?? "Bank"} connected. Pick the Stash account each of its accounts feeds below.`;
    });

  const setMode = (item: FeedItem, mode: "shadow" | "live") => {
    if (mode === item.mode) return;
    if (
      mode === "live" &&
      !window.confirm(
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
      const now = r.stored ? `${r.stored} new line${r.stored === 1 ? "" : "s"} from ${item.institutionName}.` : `Nothing new from ${item.institutionName} yet.`;
      return r.refreshed ? `${now} Plaid is also checking the bank now; anything it finds arrives in a few minutes.` : now;
    });

  const remove = (item: FeedItem) => {
    if (
      !window.confirm(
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

  const pick = (account: FeedAccount, value: string) =>
    run(`pick:${account.accountId}`, async () => {
      const body = value === SKIP ? { skip: true } : { financialAccountId: value || null };
      const r = await post(`/api/plaid/accounts/${encodeURIComponent(account.accountId)}`, body, "PATCH");
      if (r.processed === "busy") return "Saved. A sync is running; its waiting lines are handled on the next one.";
      if (typeof r.processed === "number" && r.processed > 0) return `Saved, and ${r.processed} waiting line${r.processed === 1 ? "" : "s"} handled.`;
    });

  if (!state && !error) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Loading…
      </div>
    );
  }

  if (state && !state.configured) {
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
        Brings in every <em>posted</em> transaction, including the ones no alert email covers — usually the next day.
        Each is checked against what Stash already has, so a purchase an alert or you already recorded isn&apos;t added
        twice.
      </p>

      {state?.access && (
        <OwnKeys
          access={state.access}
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

      {state?.items.map((item) => (
        <div key={item.id} className="rounded-lg border border-charcoal-dark bg-[#2C2C2C] p-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Landmark className="w-4 h-4 text-gray-400 shrink-0" aria-hidden />
              <span className="text-white font-medium truncate">{item.institutionName}</span>
            </div>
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

          <p className="text-xs text-gray-400">
            {item.mode === "shadow"
              ? "Shadow: lines are read and checked, but nothing is added. Compare the shadow report with what you log."
              : "Live: lines nothing in Stash already shows are added — and asked about in To categorize."}{" "}
            Lines that posted from {item.startDate} on · synced {ago(item.lastSyncedAt)}
            {item.connectedByName ? ` · connected by ${item.connectedByName}` : ""}
          </p>
          <p className="text-xs text-gray-500">{countLine(item.counts)}</p>

          <div className="space-y-2">
            {item.accounts.map((a) => {
              const value = a.skip ? SKIP : (a.financialAccountId ?? "");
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
                    onChange={(e) => pick(a, e.target.value)}
                    disabled={busy !== null}
                    aria-label={`Stash account for ${a.name}`}
                    className="bg-[#1A1A1A] border border-charcoal-dark rounded-md px-2 py-1 text-sm text-gray-200 max-w-[14rem]"
                  >
                    <option value="">Choose a Stash account…</option>
                    {activeAccounts.map((fa) => (
                      <option key={fa.id} value={fa.id}>
                        {fa.name}
                      </option>
                    ))}
                    <option value={SKIP}>Don&apos;t import</option>
                  </select>
                </div>
              );
            })}
          </div>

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
            {item.mode === "shadow" && (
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
      ))}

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
          </button>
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
  hasOwnKeyConnections,
  disabled,
  onSave,
  onRemove,
}: {
  access: Access;
  hasOwnKeyConnections: boolean;
  disabled: boolean;
  onSave: (body: { clientId: string; secret: string; env: "production" | "sandbox" }) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [env, setEnv] = useState<"production" | "sandbox">("production");
  const [copied, setCopied] = useState(false);
  // Set after mount: the server render has no origin, and a mismatch would
  // break hydration.
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const redirect = `${origin}/plaid/oauth`;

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
          onClick={() => {
            if (hasOwnKeyConnections) {
              window.alert("Disconnect the banks connected with these keys first.");
              return;
            }
            if (window.confirm("Remove your Plaid keys from this Stash?")) onRemove();
          }}
          disabled={disabled}
          className="text-gray-400 hover:text-red-300"
        >
          Remove
        </button>
      </div>
    );
  }

  const copyRedirect = async () => {
    try {
      await navigator.clipboard.writeText(redirect);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The address is on screen to copy by hand.
    }
  };

  return (
    <div className="rounded-lg border border-charcoal-dark bg-[#2C2C2C] p-3 space-y-3 text-sm">
      {!access.own && (
        <p className="text-gray-300">
          Bank connections on this Stash use a Plaid account. To connect your banks, use a free Plaid account of your own
          — it takes about 15 minutes, plus Plaid&apos;s approval.
        </p>
      )}
      <ol className="list-decimal pl-5 space-y-2 text-gray-300">
        <li>
          Sign up at{" "}
          <a href="https://dashboard.plaid.com/signup" target="_blank" rel="noreferrer" className="text-[#50C878] hover:brightness-110">
            dashboard.plaid.com
          </a>{" "}
          and request the free <strong>Trial</strong> plan (real bank data, up to 10 bank connections). Plaid reviews each
          request.
        </li>
        <li>
          In the Plaid Dashboard, go to <strong>Developers → API → Allowed redirect URIs</strong> and add:
          <span className="mt-1 flex items-center gap-2">
            <code className="px-2 py-1 rounded bg-[#1A1A1A] text-gray-200 break-all">{redirect}</code>
            <button type="button" onClick={copyRedirect} className="text-xs text-[#50C878] hover:brightness-110 shrink-0">
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
        </li>
        <li>
          In <strong>Developers → Keys</strong>, copy your <strong>client ID</strong> and your <strong>Production</strong>{" "}
          secret and paste them below.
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
