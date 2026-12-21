"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { PlusCircle } from "lucide-react";
import { isSectionActive, sectionByKey } from "@/components/navSections";
import { badgeText, useReviewCount } from "@/components/useReviewCount";

/**
 * The installed app's bottom bar: ＋, Review, Budget, Net Worth, Settings,
 * left to right. ＋ (a plus in a circle, the same icon as the
 * sidebar's Add, gray like the other icons) sits under the left thumb and opens the Add sheet
 * (Expense or Transfer); the rest are the sections, in the phone's order
 * (the sidebar keeps the computer's). Settings is a tab because the sidebar
 * doesn't exist in the installed app: this bar is the only way there.
 */
const PHONE_ORDER = (["review", "budget", "netWorth", "settings"] as const).map(sectionByKey);

export default function BottomNav({ onAdd }: { onAdd: () => void }) {
  const pathname = usePathname();
  const reviewCount = useReviewCount();

  return (
    <nav
      className="hidden standalone:flex fixed bottom-0 left-0 right-0 z-50 bg-[#3A3A3A] border-t border-charcoal-dark items-center justify-around"
      style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
    >
      <button
        type="button"
        onClick={onAdd}
        aria-label="Add an expense or transfer"
        className="flex items-center justify-center p-4 text-gray-400 hover:text-gray-200 transition-colors"
      >
        <PlusCircle className="w-7 h-7" />
      </button>
      {PHONE_ORDER.map((section) => {
        const { href, icon: Icon, label, key } = section;
        const isActive = isSectionActive(section, pathname);
        const badge = key === "review" && reviewCount ? reviewCount : 0;
        return (
          <Link
            key={href}
            href={href}
            aria-label={badge ? `${label}, ${badge} to categorize` : label}
            className={`relative flex items-center justify-center p-4 transition-colors ${
              isActive ? "text-[#50C878]" : "text-gray-400 hover:text-gray-200"
            }`}
          >
            <Icon className="w-7 h-7" />
            {badge > 0 && (
              <span className="absolute top-2 right-1.5 min-w-[1.25rem] rounded-full bg-[#50C878] px-1 text-center text-[11px] font-semibold leading-5 text-white tabular-nums">
                {badgeText(badge)}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
