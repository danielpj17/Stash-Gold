"use client";

import { useEffect, useState } from "react";

/**
 * This Stash's `/plaid/oauth` address with a Copy button — the exact value
 * the Plaid Dashboard's "Allowed redirect URIs" needs (Settings' own-keys form
 * shows the same one). Set after mount: the server render has no origin, and
 * a mismatch would break hydration.
 */
export default function RedirectUri() {
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => setOrigin(window.location.origin), []);
  const uri = `${origin}/plaid/oauth`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The address is on screen to copy by hand.
    }
  };

  return (
    <span className="flex flex-wrap items-center gap-2">
      <code className="px-2 py-1 rounded bg-[#1A1A1A] text-gray-200 break-all">{uri}</code>
      <button type="button" onClick={copy} className="text-xs text-[#50C878] hover:brightness-110 shrink-0">
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
