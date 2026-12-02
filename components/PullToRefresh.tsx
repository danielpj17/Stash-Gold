"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

/**
 * Pull down from the top of a page to reload it — in the installed PWA only.
 * iOS gives a home-screen app no pull-to-refresh of its own, and Stash has no
 * address bar there either, so without this there is no way to pick up a new
 * deployment or fresh data short of closing the app.
 *
 * A full reload, not `triggerRefresh()`: it is the only thing that also loads
 * a newly deployed build. It remounts `PlaidRefreshOnOpen` as well, so the
 * banks are asked to check again (still throttled on the server).
 *
 * Listeners are passive and never cancel scrolling: the pull rides iOS's own
 * top-of-page bounce, and this only draws the indicator and decides on
 * release. A pull is ignored when it starts inside something scrolled away
 * from its top or inside anything fixed (a modal, the bottom nav), so it
 * can't throw away an open form.
 */
const TRIGGER_PX = 70;
const MAX_PX = 110;
/** The finger travels twice as far as the indicator: it feels like a pull. */
const RESISTANCE = 0.5;

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function pullBlocked(target: EventTarget | null): boolean {
  for (let n = target instanceof Element ? target : null; n && n !== document.body; n = n.parentElement) {
    if (n.scrollTop > 0) return true;
    if (getComputedStyle(n).position === "fixed") return true;
  }
  return false;
}

async function reload() {
  // Let a newly deployed service worker install first, without waiting long.
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await Promise.race([reg.update(), new Promise((r) => setTimeout(r, 1500))]);
  } catch {
    // No worker, or the check failed: reload anyway.
  }
  window.location.reload();
}

export default function PullToRefresh() {
  const [enabled, setEnabled] = useState(false);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = useRef<number | null>(null);
  const pullRef = useRef(0);

  useEffect(() => {
    setEnabled(isStandalone());
  }, []);

  useEffect(() => {
    if (!enabled) return;

    const set = (px: number) => {
      pullRef.current = px;
      setPull(px);
    };
    const onStart = (e: TouchEvent) => {
      if (refreshing || e.touches.length !== 1 || window.scrollY > 0 || pullBlocked(e.target)) {
        startY.current = null;
        return;
      }
      startY.current = e.touches[0].clientY;
    };
    const onMove = (e: TouchEvent) => {
      if (startY.current === null) return;
      const dy = e.touches[0].clientY - startY.current;
      if (dy <= 0 || window.scrollY > 0) {
        if (pullRef.current !== 0) set(0);
        return;
      }
      set(Math.min(MAX_PX, dy * RESISTANCE));
    };
    const onEnd = () => {
      if (startY.current === null) return;
      startY.current = null;
      if (pullRef.current >= TRIGGER_PX) {
        setRefreshing(true);
        set(TRIGGER_PX);
        void reload();
      } else {
        set(0);
      }
    };

    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd, { passive: true });
    window.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
    };
  }, [enabled, refreshing]);

  if (!enabled || (pull === 0 && !refreshing)) return null;

  const ready = pull >= TRIGGER_PX;
  return (
    <div
      aria-hidden
      className="fixed left-0 right-0 z-[60] flex justify-center pointer-events-none"
      style={{ top: `calc(env(safe-area-inset-top, 0px) + ${pull - 36}px)` }}
    >
      <div
        className={`w-9 h-9 rounded-full bg-[#2C2C2C] border border-charcoal-dark shadow-lg flex items-center justify-center ${
          ready || refreshing ? "text-[#50C878]" : "text-gray-400"
        }`}
      >
        <RefreshCw
          className={`w-4 h-4 ${refreshing ? "animate-spin" : ""}`}
          style={refreshing ? undefined : { transform: `rotate(${(pull / TRIGGER_PX) * 270}deg)` }}
        />
      </div>
    </div>
  );
}
