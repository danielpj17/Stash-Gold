"use client";

import { useEffect, useState } from "react";

/**
 * A value to paste somewhere else (Plaid's Dashboard), shown with a Copy
 * button. Either fixed `text`, or `path` on this Stash's own address — `""`
 * for the address itself, `"/plaid/oauth"` for the redirect URI.
 *
 * The address is read after mount: the server render has no origin, and a
 * mismatch would break hydration.
 */
export default function CopyValue({ text, path }: { text?: string; path?: string }) {
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => setOrigin(window.location.origin), []);
  const value = path !== undefined ? `${origin}${path}` : (text ?? "");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // It's on screen to copy by hand.
    }
  };

  return (
    <span className="flex items-start gap-2">
      <code className="px-2 py-1 rounded bg-[#1A1A1A] text-gray-200 break-words whitespace-pre-wrap">{value}</code>
      <button type="button" onClick={copy} className="mt-1 text-xs text-[#50C878] hover:brightness-110 shrink-0">
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
