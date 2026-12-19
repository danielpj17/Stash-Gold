"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { badgeText, useReviewCount } from "@/components/useReviewCount";

type Tab = { href: string; label: string; badge?: number | null };

/**
 * The switch at the top of a section that holds two pages: Review
 * (Categorize | Reconcile) and Net Worth (Net Worth | Planner). Plain links,
 * so each page keeps its own URL, and the tab bar's section stays lit on
 * both.
 *
 * Always the first thing on the page, at the left of the full content
 * width, never inside a page's narrower centred column: the pages of one
 * section are different widths, and the switch must not jump sideways
 * when you change between them.
 */
function SectionTabs({ tabs, label }: { tabs: Tab[]; label: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label={label} className="inline-flex rounded-lg border border-charcoal-dark bg-[#252525] p-0.5">
      {tabs.map((tab) => {
        const active = pathname === tab.href || pathname.startsWith(tab.href + "/");
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm transition-colors ${
              active ? "bg-[#50C878] text-white" : "text-gray-300 hover:text-white hover:bg-[#2d2d2d]"
            }`}
          >
            {tab.label}
            {typeof tab.badge === "number" && tab.badge > 0 && (
              <span
                className={`min-w-[1.25rem] rounded-full px-1.5 text-center text-[11px] font-semibold leading-5 tabular-nums ${
                  active ? "bg-white/25 text-white" : "bg-[#50C878] text-white"
                }`}
              >
                {badgeText(tab.badge)}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

export function ReviewTabs() {
  const count = useReviewCount();
  return (
    <SectionTabs
      label="Review"
      tabs={[
        { href: "/categorize", label: "Categorize", badge: count },
        { href: "/reconcile", label: "Reconcile" },
      ]}
    />
  );
}

export function NetWorthTabs() {
  return (
    <SectionTabs
      label="Net Worth"
      tabs={[
        { href: "/net-worth", label: "Net Worth" },
        { href: "/investment-calculator", label: "Planner" },
      ]}
    />
  );
}
