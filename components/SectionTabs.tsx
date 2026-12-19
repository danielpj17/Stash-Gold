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
 * Placed by `SectionHeader`, centred in the page's title row, so it sits in
 * the same spot on every page of a section however wide the page is.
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

/**
 * A section page's title row with its switch in the middle: `left` (the
 * title) and `right` (the page's controls) either side.
 *
 * From xl it is one row, a grid of 1fr | auto | 1fr, so the switch is at the
 * exact centre of the row whatever the sides hold. Every row it is used in
 * is centred in the content area (full width, or a page's `mx-auto`
 * column), so the switch lands in the same place on each page, and the
 * row's fixed minimum height keeps it at the same height too. (The page
 * always reserves room for a scrollbar, `scrollbar-gutter` in globals.css,
 * or a long page would sit half a scrollbar left of a short one.) Narrower,
 * there is no room beside a title: the switch gets its own centred row
 * above the title and controls. `wrap` lets a busy page (Reconcile) put its
 * title and controls on two lines there instead of squeezing both.
 */
export function SectionHeader({ tabs, left, right, wrap = false }: {
  tabs: React.ReactNode;
  left?: React.ReactNode;
  right?: React.ReactNode;
  wrap?: boolean;
}) {
  return (
    <div className="space-y-3 xl:space-y-0 xl:grid xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] xl:items-center xl:gap-4 xl:min-h-11">
      <div className="flex justify-center xl:col-start-2 xl:row-start-1">{tabs}</div>
      {(left || right) && (
        <div className={`flex items-center justify-between gap-2 sm:gap-3 xl:contents ${wrap ? "flex-wrap" : ""}`}>
          <div className="min-w-0 xl:col-start-1 xl:row-start-1">{left}</div>
          <div className="min-w-0 xl:col-start-3 xl:row-start-1 xl:justify-self-end">{right}</div>
        </div>
      )}
    </div>
  );
}
