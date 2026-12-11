"use client";

import type { ReactNode } from "react";

/**
 * A full-width row you can tap anywhere on, with a switch at the right —
 * a settings-list option instead of a native checkbox, which is a 13px
 * target on a phone.
 */
export default function ToggleRow({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`flex w-full items-center gap-3 rounded-lg px-3 py-3 sm:py-2.5 text-left transition disabled:opacity-60 disabled:cursor-wait ${
        checked ? "bg-[#50C878]/10" : "[@media(hover:hover)]:hover:bg-white/5"
      }`}
    >
      <span className="min-w-0 flex-1">
        <span className={`block text-[15px] sm:text-sm ${checked ? "text-white" : "text-gray-200"}`}>
          {label}
        </span>
        {description && <span className="mt-0.5 block text-xs text-gray-500">{description}</span>}
      </span>
      <span
        aria-hidden
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
          checked ? "bg-[#50C878]" : "bg-[#3a3a3a]"
        }`}
      >
        <span
          className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
            checked ? "translate-x-[22px]" : "translate-x-0.5"
          }`}
        />
      </span>
    </button>
  );
}
