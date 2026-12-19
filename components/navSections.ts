import { PiggyBank, ClipboardCheck, TrendingUp, Settings, type LucideIcon } from "lucide-react";

/**
 * The app's four sections, shared by the sidebar and the installed app's
 * bottom bar so the two can't disagree about where a page belongs. The fifth
 * control in both is ＋ (Add an expense or a transfer), which opens a sheet
 * rather than a page.
 *
 * Each section owns more than one page: Review is To categorize and
 * Reconcile, Net Worth includes the Planner, and Settings includes the pages
 * its cards open. `match` lists the path prefixes that light the section up.
 * The order here is the computer's (the sidebar); the bottom bar orders them
 * itself.
 */
export type NavSection = {
  key: "budget" | "review" | "netWorth" | "settings";
  href: string;
  label: string;
  icon: LucideIcon;
  match: string[];
};

export const NAV_SECTIONS: NavSection[] = [
  { key: "budget", href: "/", label: "Budget", icon: PiggyBank, match: [] },
  { key: "review", href: "/categorize", label: "Review", icon: ClipboardCheck, match: ["/categorize", "/reconcile"] },
  {
    key: "netWorth",
    href: "/net-worth",
    label: "Net Worth",
    icon: TrendingUp,
    match: ["/net-worth", "/investment-calculator"],
  },
  {
    key: "settings",
    href: "/settings",
    label: "Settings",
    icon: Settings,
    match: ["/settings", "/rules", "/sync-status"],
  },
];

export function sectionByKey(key: NavSection["key"]): NavSection {
  return NAV_SECTIONS.find((s) => s.key === key)!;
}

/** Budget is the root page, so it is active on "/" only. */
export function isSectionActive(section: NavSection, pathname: string): boolean {
  if (section.href === "/") return pathname === "/";
  return section.match.some((prefix) => pathname === prefix || pathname.startsWith(prefix + "/"));
}
