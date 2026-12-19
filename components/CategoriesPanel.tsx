"use client";

import { useCallback, useRef, useState } from "react";
import { ArchiveRestore, Archive, ChevronDown, GripVertical, Loader2, Plus, Trash2, Undo2 } from "lucide-react";
import DeleteCategoryDialog from "@/components/DeleteCategoryDialog";
import GlassDropdown from "@/components/GlassDropdown";
import { stashConfirm } from "@/components/StashDialog";
import ToggleRow from "@/components/ToggleRow";
import { useCategories } from "@/contexts/CategoriesContext";
import { useRefresh } from "@/contexts/RefreshContext";
import { CATEGORY_PALETTE, MAX_CATEGORY_NAME, type BudgetCategory, type CashFlowRole } from "@/lib/categories";
import { usageMoney, type CategoryUsage } from "@/lib/categoryUsage";

const CASH_FLOW_OPTIONS: Array<{ value: CashFlowRole; label: string }> = [
  { value: "spending", label: "Spending" },
  { value: "investing", label: "Investing" },
  { value: "none", label: "Neither" },
];

type State = { categories: BudgetCategory[]; editable: boolean };

async function request(url: string, method: string, body?: unknown): Promise<State & { undoId?: string | null }> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error ?? `Something went wrong (${res.status})`);
  return data;
}

/**
 * Settings → Categories: the household's own budget categories. Add, rename,
 * recolor, drag into order, archive, delete (`DeleteCategoryDialog` asks where
 * everything goes first). One list per household: both people in a shared
 * Stash see the same one, and nobody else's is touched (lib/categoriesDb.ts).
 */
export default function CategoriesPanel() {
  const { categories, active, editable, loading, error: loadError, setState, refresh } = useCategories();
  const { triggerRefresh } = useRefresh();

  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<BudgetCategory | null>(null);
  const [undo, setUndo] = useState<{ id: string; name: string } | null>(null);

  const archived = categories.filter((c) => c.archived);

  /** Runs one change; `reload` when stored transactions or budgets changed too. */
  const run = useCallback(
    async (change: () => Promise<State>, opts: { reload?: boolean } = {}): Promise<boolean> => {
      setBusy(true);
      setError("");
      try {
        const next = await change();
        setState({ categories: next.categories, editable: next.editable });
        if (opts.reload) triggerRefresh();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Something went wrong");
        void refresh();
        return false;
      } finally {
        setBusy(false);
      }
    },
    [refresh, setState, triggerRefresh],
  );

  const patch = (cat: BudgetCategory, body: Record<string, unknown>) =>
    run(() => request(`/api/categories/${cat.id}`, "PATCH", body), { reload: body.name !== undefined });

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newName.trim();
    if (name && (await run(() => request("/api/categories", "POST", { name })))) setNewName("");
  };

  const archive = async (cat: BudgetCategory) => {
    setBusy(true);
    let usage: CategoryUsage | null = null;
    try {
      const res = await fetch(`/api/categories/${cat.id}`, { cache: "no-store" });
      if (res.ok) usage = (await res.json()) as CategoryUsage;
    } catch {
      // The preview is extra: archiving changes nothing that can't be restored.
    } finally {
      setBusy(false);
    }
    const lines = [`Archive ${cat.name}? It leaves every list from this month on. Past months keep it, and you can restore it any time.`];
    if (usage && usage.budget.thisMonth > 0) {
      lines.push(`Its ${usageMoney(usage.budget.thisMonth)} budget stops counting this month.`);
    }
    const rules = usage?.merchants.filter((m) => m.auto || m.shortlist).length ?? 0;
    if (rules > 0) {
      lines.push(`${rules} merchant rule${rules === 1 ? " uses" : "s use"} it. Stash won't file into it while it's archived.`);
    }
    if (await stashConfirm(lines.join(" "), { ok: "Archive" })) {
      if (await patch(cat, { archived: true })) setOpenId(null);
    }
  };

  // ---- Drag to reorder (pointer events, as in ManageAccountsModal: HTML5
  // drag fires nothing on touch, and this page is in the installed app).
  const [dragOrder, setDragOrder] = useState<BudgetCategory[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement | null>());
  const rows = dragOrder ?? active;

  const move = (list: BudgetCategory[], from: number, to: number) => {
    const next = [...list];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return next;
  };

  const commitOrder = (next: BudgetCategory[]) => {
    const all = [...next, ...archived];
    setState({ categories: all, editable }); // optimistic: the list must not snap back
    setDragOrder(null);
    void run(() => request("/api/categories", "PATCH", { order: all.map((c) => c.id) }));
  };

  const onDragMove = (event: React.PointerEvent) => {
    if (!dragId) return;
    const from = rows.findIndex((c) => c.id === dragId);
    if (from < 0) return;
    let to = from;
    for (let i = 0; i < rows.length; i += 1) {
      const rect = rowRefs.current.get(rows[i].id)?.getBoundingClientRect();
      if (!rect) continue;
      const middle = rect.top + rect.height / 2;
      if (i < from && event.clientY < middle) {
        to = i;
        break;
      }
      if (i > from && event.clientY > middle) to = i;
    }
    if (to !== from) setDragOrder(move(rows, from, to));
  };

  const onDragEnd = () => {
    if (!dragId) return;
    setDragId(null);
    if (dragOrder && dragOrder.some((c, i) => c.id !== active[i]?.id)) commitOrder(dragOrder);
    else setDragOrder(null);
  };

  if (categories.length === 0) {
    return (
      <p className="text-sm text-gray-400">{loading ? "Loading…" : loadError ?? "Couldn't load your categories."}</p>
    );
  }

  return (
    <>
      <div className="space-y-4">
        {!editable && !loading && (
          <p className="text-sm text-yellow-200/90">
            Editing needs one database update first: run docs/migrations/021-budget-categories.sql.
          </p>
        )}

        {undo && (
          <div className="flex items-center gap-3 rounded-lg bg-[#50C878]/10 px-3 py-2 text-sm text-gray-200">
            <span className="min-w-0 flex-1">{undo.name} was deleted and everything in it moved.</span>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(() => request("/api/categories/undo", "POST", { id: undo.id }), { reload: true }).then(
                  (ok) => ok && setUndo(null),
                )
              }
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[#50C878] hover:bg-[#50C878]/10 disabled:opacity-50"
            >
              <Undo2 className="w-4 h-4" aria-hidden /> Undo
            </button>
          </div>
        )}

        <form onSubmit={add} className="flex gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={MAX_CATEGORY_NAME}
            placeholder="New category"
            aria-label="New category name"
            disabled={!editable}
            className="min-w-0 flex-1 rounded-md bg-[#1f1f1f] border border-charcoal-dark px-3 py-2 text-white focus:outline-none focus:border-[#50C878] disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!editable || busy || !newName.trim()}
            className="inline-flex items-center gap-2 rounded-md bg-[#50C878] px-4 py-2 font-semibold text-charcoal disabled:opacity-50 hover:brightness-110 transition"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <Plus className="w-4 h-4" aria-hidden />}
            Add
          </button>
        </form>

        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}

        <ul className="divide-y divide-charcoal-dark">
          {rows.map((cat, index) => {
            const open = openId === cat.id;
            return (
              <li
                key={cat.id}
                ref={(el) => {
                  rowRefs.current.set(cat.id, el);
                }}
                className={dragId === cat.id ? "bg-[#333] ring-1 ring-inset ring-[#50C878]/40" : ""}
              >
                <div className="flex items-center gap-2 py-1">
                  <button
                    type="button"
                    disabled={!editable || busy}
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      setDragOrder(active);
                      setDragId(cat.id);
                    }}
                    onPointerMove={onDragMove}
                    onPointerUp={onDragEnd}
                    onPointerCancel={onDragEnd}
                    onKeyDown={(e) => {
                      const to = e.key === "ArrowUp" ? index - 1 : e.key === "ArrowDown" ? index + 1 : -1;
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                      e.preventDefault();
                      if (to >= 0 && to < active.length) commitOrder(move(active, index, to));
                    }}
                    style={{ touchAction: "none" }}
                    title="Drag to reorder, or focus and use the arrow keys"
                    aria-label={`Reorder ${cat.name}`}
                    className="shrink-0 p-2 -ml-2 rounded-md text-gray-500 hover:text-gray-200 cursor-grab active:cursor-grabbing focus:outline-none focus:text-[#50C878] disabled:opacity-40"
                  >
                    <GripVertical className="w-4 h-4" aria-hidden />
                  </button>
                  <button
                    type="button"
                    disabled={!editable}
                    aria-expanded={open}
                    onClick={() => setOpenId(open ? null : cat.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left text-gray-200 hover:text-white"
                  >
                    <span className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: cat.color }} aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{cat.name}</span>
                    {editable && (
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 text-gray-500 transition-transform ${open ? "rotate-180" : ""}`}
                        aria-hidden
                      />
                    )}
                  </button>
                </div>

                {open && (
                  <div className="pb-4 pl-7 space-y-3">
                    <label className="block">
                      <span className="block text-xs text-gray-400 mb-1">Name</span>
                      <input
                        key={cat.name}
                        defaultValue={cat.name}
                        maxLength={MAX_CATEGORY_NAME}
                        disabled={busy}
                        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                        onBlur={(e) => {
                          const input = e.currentTarget;
                          const next = input.value.trim().replace(/\s+/g, " ");
                          if (!next || next === cat.name) input.value = cat.name;
                          else void patch(cat, { name: next }).then((ok) => !ok && (input.value = cat.name));
                        }}
                        className="w-full rounded-md bg-[#1f1f1f] border border-charcoal-dark px-3 py-2 text-white focus:outline-none focus:border-[#50C878]"
                      />
                      <span className="block text-xs text-gray-500 mt-1">
                        A new name applies everywhere, past transactions included.
                      </span>
                    </label>

                    <div>
                      <span className="block text-xs text-gray-400 mb-1">Color</span>
                      <div className="flex flex-wrap gap-2">
                        {CATEGORY_PALETTE.map((color) => {
                          const on = color.toLowerCase() === cat.color.toLowerCase();
                          return (
                            <button
                              key={color}
                              type="button"
                              disabled={busy}
                              aria-label={`Color ${color}`}
                              aria-pressed={on}
                              onClick={() => !on && void patch(cat, { color })}
                              className={`w-7 h-7 rounded-md ${on ? "ring-2 ring-white ring-offset-2 ring-offset-[#252525]" : "hover:brightness-110"}`}
                              style={{ backgroundColor: color }}
                            />
                          );
                        })}
                      </div>
                    </div>

                    <div>
                      <span className="block text-xs text-gray-400 mb-1">In Net Worth&apos;s cash flow, counts as</span>
                      <GlassDropdown
                        aria-label={`How ${cat.name} counts in cash flow`}
                        value={cat.cashFlow}
                        options={CASH_FLOW_OPTIONS}
                        onChange={(cashFlow) => void patch(cat, { cashFlow })}
                        size="md"
                        className="w-full sm:w-56"
                      />
                    </div>

                    <div className="-mx-3">
                      <ToggleRow
                        checked={cat.tips}
                        disabled={busy}
                        onChange={(tips) => void patch(cat, { tips })}
                        label="Purchases can have a tip"
                        description="The final amount may be more than the card alert's, as at a restaurant."
                      />
                      <ToggleRow
                        checked={cat.gasHolds}
                        disabled={busy}
                        onChange={(gasHolds) => void patch(cat, { gasHolds })}
                        label="Pumps place a hold first"
                        description="The alert may be a $1 or round-number hold before the real fill-up."
                      />
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy || active.length <= 1}
                        onClick={() => void archive(cat)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-charcoal-dark px-3 py-1.5 text-sm text-gray-200 hover:text-white hover:bg-[#333] disabled:opacity-50"
                      >
                        <Archive className="w-4 h-4" aria-hidden /> Archive
                      </button>
                      <button
                        type="button"
                        disabled={busy || active.length <= 1}
                        onClick={() => setDeleting(cat)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-charcoal-dark px-3 py-1.5 text-sm text-red-400 hover:bg-red-400/10 disabled:opacity-50"
                      >
                        <Trash2 className="w-4 h-4" aria-hidden /> Delete
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {archived.length > 0 && (
          <div>
            <h3 className="text-xs font-medium uppercase tracking-wide text-gray-500">Archived</h3>
            <ul className="divide-y divide-charcoal-dark">
              {archived.map((cat) => (
                <li key={cat.id} className="flex items-center gap-2 py-2 text-gray-400">
                  <span className="w-3 h-3 rounded-sm shrink-0 opacity-60" style={{ backgroundColor: cat.color }} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{cat.name}</span>
                  <button
                    type="button"
                    disabled={busy || !editable}
                    onClick={() => void patch(cat, { archived: false })}
                    className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm hover:text-white hover:bg-[#333] disabled:opacity-50"
                  >
                    <ArchiveRestore className="w-4 h-4" aria-hidden /> Restore
                  </button>
                  <button
                    type="button"
                    disabled={busy || !editable}
                    onClick={() => setDeleting(cat)}
                    aria-label={`Delete ${cat.name}`}
                    className="p-2 rounded-md text-red-400 hover:bg-red-400/10 disabled:opacity-50"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

      </div>

      {deleting && (
        <DeleteCategoryDialog
          category={deleting}
          others={active.filter((c) => c.id !== deleting.id)}
          onClose={() => setDeleting(null)}
          onArchive={
            deleting.archived
              ? undefined
              : () => {
                  const cat = deleting;
                  setDeleting(null);
                  void patch(cat, { archived: true });
                }
          }
          onDelete={async (body) => {
            const data = await request(`/api/categories/${deleting.id}`, "DELETE", body);
            setState({ categories: data.categories, editable: data.editable });
            setUndo(data.undoId ? { id: data.undoId, name: deleting.name } : null);
            setError("");
            setDeleting(null);
            triggerRefresh();
          }}
        />
      )}
    </>
  );
}
