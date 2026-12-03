"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

/**
 * Where Categorize's Back button goes: the last page visited outside the
 * Categorize area. Categorize is reached from New Expense, Settings, the
 * dashboard, Email sync and more, so a fixed Back link was wrong for most of
 * them — and `history.back()` is wrong too, because answering an item pushes
 * /categorize again and a notification tap opens it with no history at all.
 *
 * /categorize, /categorize/[id] and /rules (reached from Categorize, with its
 * own link back) are never recorded, so a trip through them keeps the page you
 * started from. Kept in sessionStorage (a path, not data) so the installed
 * app's pull-to-refresh reload doesn't lose it.
 */
const KEY = "stash-categorize-return";
export const CATEGORIZE_RETURN_FALLBACK = "/new-expense";

function insideCategorize(path: string): boolean {
  return path === "/categorize" || path.startsWith("/categorize/") || path === "/rules";
}

export function readCategorizeReturn(): string {
  try {
    const saved = window.sessionStorage.getItem(KEY);
    // Only an in-app path: never a full URL or a protocol-relative one.
    if (saved && saved.startsWith("/") && !saved.startsWith("//")) return saved;
  } catch {
    // Storage blocked: fall through to the default.
  }
  return CATEGORIZE_RETURN_FALLBACK;
}

/** Mounted once per page by DashboardLayout; renders nothing. */
export default function CategorizeReturnTracker() {
  const pathname = usePathname();
  useEffect(() => {
    if (!pathname || insideCategorize(pathname)) return;
    try {
      window.sessionStorage.setItem(KEY, pathname + window.location.search);
    } catch {
      // Storage blocked: Back falls back to New Expense.
    }
  }, [pathname]);
  return null;
}
