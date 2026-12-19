"use client";

import { useEffect, useState } from "react";
import { useRefresh } from "@/contexts/RefreshContext";

/**
 * How many items wait in To categorize, for the Review badge in the sidebar
 * and the bottom bar. Both remount on every page, and each read of
 * /api/categorize also runs the unattended settle, so the count is shared and
 * fetched at most once a minute — or again after a save (`refreshKey`).
 * Null until known, and when email sync isn't set up.
 */
const MAX_AGE_MS = 60_000;
let cached: { count: number; at: number; key: number } | null = null;
let inflight: Promise<number | null> | null = null;

function load(): Promise<number | null> {
  inflight ??= fetch("/api/categorize?summary=1", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { count?: number } | null) => (typeof data?.count === "number" ? data.count : null))
    .catch(() => null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function useReviewCount(): number | null {
  const { refreshKey } = useRefresh();
  // Read after mount like every client cache here: the server render has none.
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (cached) setCount(cached.count);
    const fresh = cached && cached.key === refreshKey && Date.now() - cached.at < MAX_AGE_MS;
    if (!fresh) {
      void load().then((n) => {
        if (n === null) return;
        cached = { count: n, at: Date.now(), key: refreshKey };
        if (!cancelled) setCount(n);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  return count;
}

/** "99+" past 99, so the badge stays a dot-sized pill. */
export function badgeText(count: number): string {
  return count > 99 ? "99+" : String(count);
}
