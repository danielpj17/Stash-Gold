"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Stash's own alert/confirm, in place of `window.alert` / `window.confirm`.
 *
 * The browser titles its dialogs with the site's address ("stash-gold.vercel.app
 * says") and a page can't change that, so these draw their own, titled
 * "Stash". Call from anywhere, no hook needed:
 *
 *   if (!(await stashConfirm("Delete this?"))) return;
 *   await stashAlert("Done.");
 *
 * `<StashDialogHost />` (mounted once, in Providers) shows them one at a time,
 * in order. Requests are handed over on the next tick, so a call made while
 * React is rendering never updates the host mid-render.
 */

type Labels = { ok?: string; cancel?: string };

type Request = {
  id: number;
  kind: "alert" | "confirm";
  message: string;
  labels: Labels;
  resolve: (ok: boolean) => void;
};

let nextId = 1;
let listener: ((r: Request) => void) | null = null;
const waiting: Request[] = [];

function open(kind: Request["kind"], message: string, labels: Labels = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const request: Request = { id: nextId++, kind, message, labels, resolve };
    setTimeout(() => {
      if (listener) listener(request);
      else waiting.push(request);
    }, 0);
  });
}

/**
 * OK / Cancel, or your own words for a real question (`{ ok: "Yes", cancel: "No" }`).
 * Resolves true for OK; Escape, Cancel or a tap outside are false.
 */
export function stashConfirm(message: string, labels?: Labels): Promise<boolean> {
  return open("confirm", message, labels);
}

/** A message with OK. Resolves when it's closed. */
export async function stashAlert(message: string): Promise<void> {
  await open("alert", message);
}

export function StashDialogHost() {
  const [queue, setQueue] = useState<Request[]>([]);
  const okRef = useRef<HTMLButtonElement>(null);
  const current = queue[0] ?? null;

  useEffect(() => {
    listener = (r) => setQueue((q) => [...q, r]);
    if (waiting.length) setQueue((q) => [...q, ...waiting.splice(0)]);
    return () => {
      listener = null;
    };
  }, []);

  const close = (ok: boolean) => {
    if (!current) return;
    current.resolve(current.kind === "alert" ? true : ok);
    setQueue((q) => q.slice(1));
  };

  useEffect(() => {
    if (!current) return;
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // `close` reads `current`, which is this effect's dependency.
  }, [current]);

  if (!current) return null;
  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close(false);
      }}
    >
      <div
        role={current.kind === "confirm" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={`stash-dialog-title-${current.id}`}
        aria-describedby={`stash-dialog-msg-${current.id}`}
        className="w-full max-w-sm rounded-xl bg-[#252525] border border-charcoal-dark shadow-2xl p-5 space-y-3"
      >
        <h2 id={`stash-dialog-title-${current.id}`} className="text-base font-semibold text-white">
          Stash
        </h2>
        <p id={`stash-dialog-msg-${current.id}`} className="text-sm text-gray-300 whitespace-pre-line break-words">
          {current.message}
        </p>
        <div className="flex justify-end gap-2 pt-1">
          {current.kind === "confirm" && (
            <button
              type="button"
              onClick={() => close(false)}
              className="rounded-lg bg-[#353535] px-4 py-2 text-sm text-gray-200 hover:bg-[#404040] hover:text-white transition-colors"
            >
              {current.labels.cancel ?? "Cancel"}
            </button>
          )}
          <button
            ref={okRef}
            type="button"
            onClick={() => close(true)}
            className="rounded-lg bg-[#50C878] px-5 py-2 text-sm font-medium text-[#1A1A1A] hover:brightness-110 transition"
          >
            {current.labels.ok ?? "OK"}
          </button>
        </div>
      </div>
    </div>
  );
}
