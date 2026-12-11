"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ChevronRight, Loader2, Search } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import ToggleRow from "@/components/ToggleRow";
import { useRefresh } from "@/contexts/RefreshContext";
import { EXPENSE_CATEGORIES } from "@/lib/constants";
import { fmtWhen } from "@/lib/emailSyncLabels";
import { stashAlert, stashConfirm } from "@/components/StashDialog";

type Alias = { key: string; exampleRaw: string; lastSeenAt: string | null };
type Merchant = {
  id: string;
  displayName: string;
  mode: "auto" | "ask_shortlist" | "ask_all" | "skip";
  category: string | null;
  shortlist: string[];
  defaultCategory: string | null;
  lastSeenAt: string | null;
  transactionCount: number;
  /** A deposit source (e.g. a paycheck's payer) or a Venmo payer: listed under Money in. */
  moneyIn: boolean;
  /** Has sent you money on Venmo: the Income switch applies. */
  paysYou: boolean;
  /** Their Venmo payments are Income rather than a transfer from "Other" (migration 018). */
  moneyInAsIncome: boolean;
  aliases: Alias[];
};

/**
 * "Record as Income" for a person who pays you on Venmo — a wage, not a
 * payback. It decides new payments; flipping it then offers to convert the
 * ones already recorded (setVenmoIncome).
 */
function IncomeSwitch({ m, busy, onChange }: { m: Merchant; busy: boolean; onChange: (on: boolean) => void }) {
  return (
    // Bleeds to the row's edges so its text lines up with the name above.
    <div className="-mx-3">
      <ToggleRow
        checked={m.moneyInAsIncome}
        disabled={busy}
        onChange={onChange}
        label="Record their Venmo payments as Income"
        description={
          <>
            {m.moneyInAsIncome
              ? "Each new payment is Income on your Venmo account, named as above."
              : "Off: each payment is a transfer from Other (a payback), so the balance moves but the budget doesn't."}{" "}
            Switching asks about earlier payments.
          </>
        }
      />
    </div>
  );
}

const MODE_LABELS: Record<Merchant["mode"], string> = {
  auto: "Always file as…",
  ask_shortlist: "Ask, from a shortlist",
  ask_all: "Ask, any category",
  skip: "Don't record — I log these myself",
};

/**
 * Merchant rules (plan §5.5, §5.10). Editing a rule never touches past rows;
 * "Apply to past transactions" is the one explicit way to re-file history,
 * and it shows a count first.
 */
export default function RulesPage() {
  const { triggerRefresh } = useRefresh();
  const [merchants, setMerchants] = useState<Merchant[] | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [venmoOpen, setVenmoOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/merchants", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? "Failed to load");
      setMerchants((data as { merchants: Merchant[] }).merchants);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (m: Merchant, patch: Partial<Merchant>) => {
      setBusy(true);
      setError("");
      try {
        const res = await fetch(`/api/merchants/${m.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? "Failed to save");
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  /**
   * The Income switch, then the payments already recorded: switching asks
   * whether to convert them too (never silently — a payback someone meant as
   * a payback stays one unless they say so).
   */
  const setVenmoIncome = useCallback(
    async (m: Merchant, on: boolean) => {
      await save(m, { moneyInAsIncome: on });
      setBusy(true);
      try {
        const preview = await fetch(`/api/merchants/${m.id}/venmo-income?toIncome=${on ? 1 : 0}`, { cache: "no-store" });
        const p = (await preview.json().catch(() => ({}))) as { count?: number; claimed?: number; error?: string };
        if (!preview.ok) throw new Error(p.error ?? "Failed to count earlier payments");
        const count = p.count ?? 0;
        const claimed = p.claimed ?? 0;
        const skipped = claimed
          ? ` (${claimed} matched in Reconcile ${claimed === 1 ? "stays" : "stay"} as ${claimed === 1 ? "it is" : "they are"}.)`
          : "";
        if (count === 0) {
          if (claimed) await stashAlert(`Saved for new payments.${skipped}`);
          return;
        }
        const plural = count === 1 ? "" : "s";
        // The switch is already saved; this only asks about the past.
        const question = on
          ? `New Venmo payments from ${m.displayName} will be Income.\n\nTurn their ${count} earlier payment${plural} into Income too?${skipped}`
          : `New Venmo payments from ${m.displayName} will be paybacks (transfers from Other).\n\nTurn their ${count} earlier payment${plural} back into paybacks too?${skipped}`;
        if (!(await stashConfirm(question, { ok: "Yes", cancel: "No" }))) return;
        const res = await fetch(`/api/merchants/${m.id}/venmo-income`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toIncome: on }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? "Failed to convert");
        triggerRefresh();
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed");
      } finally {
        setBusy(false);
      }
    },
    [save, load, triggerRefresh],
  );

  const applyToPast = useCallback(
    async (m: Merchant, category: string) => {
      setBusy(true);
      setError("");
      try {
        const preview = await fetch(`/api/merchants/${m.id}?category=${encodeURIComponent(category)}`, { cache: "no-store" });
        const p = (await preview.json()) as { total: number; personFiled: Array<{ category: string; count: number }> };
        if (!preview.ok) throw new Error("Failed to count");
        if (p.total === 0) {
          await stashAlert(`Every ${m.displayName} transaction is already filed as ${category}.`);
          return;
        }
        const filed = p.personFiled.filter((x) => x.category !== category);
        const detail = filed.length
          ? ` — ${filed.map((x) => `${x.count} of them you filed as ${x.category}`).join(", ")}`
          : "";
        if (!await stashConfirm(`Re-file ${p.total} ${m.displayName} transaction${p.total === 1 ? "" : "s"} as ${category}${detail}?`)) {
          return;
        }
        const res = await fetch(`/api/merchants/${m.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ category }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? "Failed");
        triggerRefresh();
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed");
      } finally {
        setBusy(false);
      }
    },
    [load, triggerRefresh],
  );

  const merge = useCallback(
    async (from: Merchant, intoId: string) => {
      const into = merchants?.find((m) => m.id === intoId);
      if (!into) return;
      if (!await stashConfirm(`Merge "${from.displayName}" into "${into.displayName}"? Its raw names and transactions move over; "${into.displayName}"'s rule applies.`)) {
        return;
      }
      setBusy(true);
      try {
        const res = await fetch("/api/merchants", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mergeFrom: from.id, mergeInto: into.id }),
        });
        if (!res.ok) throw new Error("Failed to merge");
        setOpen(into.id);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to merge");
      } finally {
        setBusy(false);
      }
    },
    [load, merchants],
  );

  const moveAlias = useCallback(
    async (alias: Alias, target: string) => {
      setBusy(true);
      try {
        const res = await fetch("/api/merchants", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(target === "__split" ? { key: alias.key, split: true } : { key: alias.key, merchantId: target }),
        });
        if (!res.ok) throw new Error("Failed to move");
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to move");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!merchants) return [];
    if (!q) return merchants;
    return merchants.filter(
      (m) => m.displayName.toLowerCase().includes(q) || m.aliases.some((a) => a.exampleRaw.toLowerCase().includes(q)),
    );
  }, [merchants, query]);
  const shown = useMemo(() => matching.filter((m) => !m.moneyIn), [matching]);
  const sources = useMemo(() => matching.filter((m) => m.moneyIn), [matching]);
  /** Bank deposit sources (a paycheck) keep a row each; Venmo payers share one. */
  const deposits = useMemo(() => sources.filter((m) => !m.paysYou), [sources]);
  const venmoPayers = useMemo(() => sources.filter((m) => m.paysYou), [sources]);
  // A search that finds a Venmo payer shows them without a tap.
  const venmoExpanded = venmoOpen || (query.trim() !== "" && venmoPayers.length > 0);
  /** Merge / move targets stay on the same side: a store never absorbs an employer. */
  const peersOf = (m: Merchant) => (merchants ?? []).filter((x) => x.id !== m.id && x.moneyIn === m.moneyIn);

  /** One Money in source: its name (the description new money gets), what it's been, the Income switch. */
  const sourceRow = (m: Merchant) => (
                <li key={m.id} className="px-3 py-2.5 space-y-1.5 text-sm">
                  <label className="block">
                    <span className="sr-only">Name for {m.displayName}</span>
                    <input
                      defaultValue={m.displayName}
                      maxLength={80}
                      onBlur={(e) => {
                        const next = e.target.value.trim();
                        if (next && next !== m.displayName) void save(m, { displayName: next });
                      }}
                      className="w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-3 py-1.5 text-white focus:outline-none focus:border-[#50C878]"
                    />
                  </label>
                  <span className="block text-xs text-gray-500 break-all">
                    {m.aliases.map((a) => a.exampleRaw).join(" · ")} · {m.transactionCount}{" "}
                    {m.paysYou ? "payment" : "deposit"}
                    {m.transactionCount === 1 ? "" : "s"} · seen {fmtWhen(m.lastSeenAt)}
                  </span>
                  {m.paysYou && (
                    <IncomeSwitch m={m} busy={busy} onChange={(on) => void setVenmoIncome(m, on)} />
                  )}
                </li>
  );

  const select = "rounded-md bg-[#1f1f1f] border border-charcoal-dark px-2 py-1.5 text-sm text-white";

  return (
    <DashboardLayout>
      <div className="space-y-4 max-w-3xl mx-auto">
        <div className="flex items-center gap-3">
          <Link
            href="/settings"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white hover:bg-[#2d2d2d] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden />
            Back
          </Link>
          <h1 className="text-xl font-semibold text-white flex-1">Merchant rules</h1>
          {busy && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
        </div>
        <p className="text-xs text-gray-400">
          How card-alert purchases get filed. A new merchant is always asked the first time. Changing a rule
          affects future purchases only — use <b>Apply to past</b> to re-file history.
        </p>
        {error && <p className="text-sm text-red-400">{error}</p>}

        <div className="relative">
          <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search merchants"
            className="w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark pl-9 pr-3 py-2 text-sm text-white placeholder:text-gray-500 focus:outline-none focus:border-[#50C878]"
          />
        </div>

        {!merchants ? (
          <p className="text-sm text-gray-400">Loading…</p>
        ) : shown.length === 0 && sources.length === 0 ? (
          <div className="rounded-xl bg-[#252525] border border-charcoal-dark p-6 text-center text-sm text-gray-400">
            No merchants yet — they appear as card alerts arrive.
          </div>
        ) : shown.length === 0 ? null : (
          <ul className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden divide-y divide-charcoal-dark">
            {shown.map((m) => {
              const isOpen = open === m.id;
              const ruleSummary =
                m.mode === "skip"
                  ? "Not recorded — you log these"
                  : m.mode === "auto"
                  ? `Always ${m.category}`
                  : m.mode === "ask_shortlist"
                    ? `Ask: ${m.shortlist.join(" / ")}`
                    : m.defaultCategory
                      ? `Ask (guess ${m.defaultCategory})`
                      : "Ask";
              return (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => setOpen(isOpen ? null : m.id)}
                    className="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-[#2c2c2c]"
                  >
                    {isOpen ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm text-white truncate">{m.displayName}</span>
                      <span className="block text-xs text-gray-500 truncate">
                        {ruleSummary} · {m.transactionCount} purchase{m.transactionCount === 1 ? "" : "s"} · seen{" "}
                        {fmtWhen(m.lastSeenAt)}
                      </span>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="px-4 pb-4 pt-1 space-y-3 text-sm">
                      <label className="block">
                        <span className="block text-xs text-gray-400 mb-1">Name</span>
                        <input
                          defaultValue={m.displayName}
                          maxLength={80}
                          onBlur={(e) => {
                            const next = e.target.value.trim();
                            if (next && next !== m.displayName) void save(m, { displayName: next });
                          }}
                          className="w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-3 py-1.5 text-white focus:outline-none focus:border-[#50C878]"
                        />
                      </label>

                      <div className="flex gap-2 flex-wrap items-end">
                        <label>
                          <span className="block text-xs text-gray-400 mb-1">Rule</span>
                          <select
                            value={m.mode}
                            className={select}
                            onChange={(e) => {
                              const mode = e.target.value as Merchant["mode"];
                              if (mode === "auto") {
                                void save(m, { mode, category: m.category ?? m.defaultCategory ?? EXPENSE_CATEGORIES[0] });
                              } else if (mode === "ask_shortlist") {
                                const shortlist = m.shortlist.length ? m.shortlist : m.defaultCategory ? [m.defaultCategory] : [EXPENSE_CATEGORIES[0]];
                                void save(m, { mode, shortlist });
                              } else {
                                void save(m, { mode });
                              }
                            }}
                          >
                            {(Object.keys(MODE_LABELS) as Merchant["mode"][]).map((k) => (
                              <option key={k} value={k}>
                                {MODE_LABELS[k]}
                              </option>
                            ))}
                          </select>
                        </label>
                        {m.mode === "auto" && (
                          <label>
                            <span className="block text-xs text-gray-400 mb-1">Category</span>
                            <select value={m.category ?? ""} className={select} onChange={(e) => void save(m, { category: e.target.value })}>
                              {EXPENSE_CATEGORIES.map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        {m.mode !== "skip" && (
                        <label>
                          <span className="block text-xs text-gray-400 mb-1">Guess (pre-selected, counts unconfirmed)</span>
                          <select
                            value={m.defaultCategory ?? ""}
                            className={select}
                            onChange={(e) => void save(m, { defaultCategory: e.target.value || null })}
                          >
                            <option value="">No guess</option>
                            {EXPENSE_CATEGORIES.map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                        </label>
                        )}
                      </div>
                      {m.paysYou && (
                        <IncomeSwitch m={m} busy={busy} onChange={(on) => void setVenmoIncome(m, on)} />
                      )}
                      {m.mode === "skip" && (
                        <p className="text-xs text-gray-400">
                          Card and bank alerts for {m.displayName} are kept but never become a transaction — for
                          something you log by hand, e.g. split across several entries.
                        </p>
                      )}

                      {m.mode === "ask_shortlist" && (
                        <div>
                          <span className="block text-xs text-gray-400 mb-1">Shortlist (&quot;Other&quot; is always offered)</span>
                          <div className="flex flex-wrap gap-2 sm:gap-1.5">
                            {EXPENSE_CATEGORIES.map((c) => {
                              const on = m.shortlist.includes(c);
                              return (
                                <button
                                  key={c}
                                  type="button"
                                  disabled={busy || (on && m.shortlist.length === 1)}
                                  onClick={() =>
                                    void save(m, { shortlist: on ? m.shortlist.filter((x) => x !== c) : [...m.shortlist, c] })
                                  }
                                  className={`px-3 py-1.5 text-[13px] sm:px-2 sm:py-1 sm:text-xs rounded-full border transition ${
                                    on ? "bg-[#50C878]/15 border-[#50C878]/50 text-[#50C878]" : "border-charcoal-dark text-gray-400 hover:text-white"
                                  }`}
                                >
                                  {c}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div>
                        <span className="block text-xs text-gray-400 mb-1">Raw names seen in alerts</span>
                        <ul className="space-y-1">
                          {m.aliases.map((a) => (
                            <li key={a.key} className="flex items-center gap-2 flex-wrap">
                              <code className="text-xs text-gray-300 flex-1 min-w-0 break-all">{a.exampleRaw}</code>
                              {peersOf(m).length > 0 || m.aliases.length > 1 ? (
                                <select
                                  value=""
                                  className={`${select} text-xs`}
                                  onChange={(e) => e.target.value && void moveAlias(a, e.target.value)}
                                >
                                  <option value="">Move to…</option>
                                  {m.aliases.length > 1 && <option value="__split">Its own merchant</option>}
                                  {peersOf(m)
                                    .map((x) => (
                                      <option key={x.id} value={x.id}>
                                        {x.displayName}
                                      </option>
                                    ))}
                                </select>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div className="flex gap-2 flex-wrap items-center pt-1 border-t border-charcoal-dark">
                        <select
                          value=""
                          className={`${select} mt-3`}
                          onChange={(e) => e.target.value && void applyToPast(m, e.target.value)}
                        >
                          <option value="">Apply to past transactions…</option>
                          {EXPENSE_CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              Re-file all as {c}
                            </option>
                          ))}
                        </select>
                        {peersOf(m).length > 0 && (
                          <select value="" className={`${select} mt-3`} onChange={(e) => e.target.value && void merge(m, e.target.value)}>
                            <option value="">Merge into…</option>
                            {peersOf(m)
                              .map((x) => (
                                <option key={x.id} value={x.id}>
                                  {x.displayName}
                                </option>
                              ))}
                          </select>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {merchants && sources.length > 0 && (
          <section className="space-y-2 pt-2">
            <h2 className="text-sm font-semibold text-white">Money in</h2>
            <p className="text-xs text-gray-400">
              Who sends you money. Bank deposits, like a paycheck, are always Income, and the name here is the
              description each new deposit gets. Money from a person on Venmo is a payback (a transfer from Other,
              described by their note) unless you switch it to Income, for someone who pays you through Venmo.
              Renaming applies to new money only; the Income switch also offers to convert earlier payments.
            </p>
            <ul className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden divide-y divide-charcoal-dark">
              {deposits.map(sourceRow)}
              {venmoPayers.length > 0 && (
                <li className="text-sm">
                  <button
                    type="button"
                    onClick={() => setVenmoOpen((o) => !o)}
                    aria-expanded={venmoExpanded}
                    className="w-full flex items-center gap-2 px-3 py-3 text-left hover:bg-white/5 transition-colors"
                  >
                    {venmoExpanded ? (
                      <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-gray-400 shrink-0" />
                    )}
                    <span className="flex-1 min-w-0">
                      <span className="block text-white">Venmo</span>
                      <span className="block text-xs text-gray-500">
                        {venmoPayers.length} {venmoPayers.length === 1 ? "person pays" : "people pay"} you
                        {(() => {
                          const n = venmoPayers.filter((m) => m.moneyInAsIncome).length;
                          return n ? ` · ${n} recorded as Income` : " · all paybacks";
                        })()}
                      </span>
                    </span>
                  </button>
                  {venmoExpanded && (
                    <ul className="border-t border-charcoal-dark bg-[#202020] divide-y divide-charcoal-dark">
                      {venmoPayers.map(sourceRow)}
                    </ul>
                  )}
                </li>
              )}
            </ul>
          </section>
        )}
      </div>
    </DashboardLayout>
  );
}
