"use client";

import { useEffect } from "react";
import { isDemo } from "@/lib/demo";

/**
 * When someone opens Stash (or comes back to it), ask Plaid to check this
 * Stash's banks that haven't been checked in 10 minutes — /api/plaid/refresh,
 * throttled per connection on the server (lib/plaid/refresh.ts). Anything new
 * arrives a minute or two later through Plaid's webhook, with a push for
 * whatever needs a category. Fire and forget: it renders nothing, and a
 * failure (no bank connections, not configured) changes nothing.
 *
 * Module state, not storage: it only saves the request on page-to-page
 * navigation; the server's throttle is the real limit.
 */
const MIN_GAP_MS = 5 * 60_000;
let lastAsked = 0;

function ask() {
  // The demo has no banks to check and refuses the route (lib/demo.ts).
  if (isDemo()) return;
  if (Date.now() - lastAsked < MIN_GAP_MS) return;
  lastAsked = Date.now();
  void fetch("/api/plaid/refresh", { method: "POST", cache: "no-store" }).catch(() => undefined);
}

export default function PlaidRefreshOnOpen() {
  useEffect(() => {
    ask();
    const onVisible = () => {
      if (document.visibilityState === "visible") ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  return null;
}
