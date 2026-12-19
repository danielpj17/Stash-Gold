"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import { Menu, PlusCircle } from "lucide-react";
import { useSidebar } from "@/contexts/SidebarContext";
import { NAV_SECTIONS, isSectionActive } from "@/components/navSections";
import { badgeText, useReviewCount } from "@/components/useReviewCount";
import SignOutButton from "./SignOutButton";
import StashLogo from "./StashLogo";

/**
 * The computer's navigation: Add (Expense or Transfer), then Budget,
 * Review, Net Worth and Settings (NAV_SECTIONS' order), one list. The open
 * section is a light gray, not the accent green. The
 * installed app hides this and uses BottomNav, which orders the same
 * sections for a thumb.
 */
export default function Sidebar({ onAdd }: { onAdd: () => void }) {
  const pathname = usePathname();
  const reviewCount = useReviewCount();
  const { collapsed, toggleCollapsed, mobileOpen, closeMobile } = useSidebar();
  const { data: session } = useSession();
  const email = session?.user?.email ?? "";

  return (
    <>
      {/* Mobile backdrop */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={closeMobile}
          aria-hidden
        />
      )}
      <aside
        className={`
          fixed left-0 top-0 z-40 h-screen bg-[#3A3A3A] border-r border-charcoal-dark
          transition-all duration-300 ease-in-out
          flex flex-col
          w-64
          lg:translate-x-0
          standalone:hidden
          ${collapsed ? "lg:w-[72px]" : "lg:w-64"}
          ${mobileOpen ? "max-lg:translate-x-0" : "max-lg:-translate-x-full"}
        `}
      >
        {/* Top: Logo + Stash + hamburger (stacked when collapsed to avoid overlap) */}
        <div
          className={`
            flex border-b border-charcoal-dark shrink-0 min-h-[4rem]
            ${collapsed ? "flex-col items-center justify-center gap-2 py-3 px-2" : "flex-row items-center justify-between gap-2 py-4 px-4"}
          `}
        >
          <div className={`flex items-center min-w-0 ${collapsed ? "justify-center" : "gap-3 flex-1"}`}>
            <span
              className="flex items-center justify-center shrink-0 text-accent overflow-visible"
              style={{ width: "1.75rem", height: "1.75rem", minWidth: "1.75rem", minHeight: "1.75rem" }}
            >
              <StashLogo />
            </span>
            {!collapsed && (
              <span className="font-semibold text-white text-xl tracking-tight truncate leading-none">
                Stash
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={toggleCollapsed}
            className="hidden lg:flex p-2 rounded-lg text-gray-400 hover:text-[#50C878] hover:bg-charcoal transition-colors shrink-0"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>

      {/* Nav */}
      <nav className="flex-1 p-3 space-y-1 overflow-y-auto scrollbar-thin">
        <p
          className={`px-3 py-2 text-xs font-semibold text-gray-500 uppercase tracking-wider ${
            collapsed ? "sr-only" : ""
          }`}
        >
          Navigation
        </p>
        {/* Add sits in the list like the sections; it opens a sheet, not a page. */}
        <button
          type="button"
          onClick={() => {
            closeMobile();
            onAdd();
          }}
          title="Add an expense or transfer"
          aria-label="Add an expense or transfer"
          className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-gray-300 hover:bg-charcoal hover:text-white transition-colors ${
            collapsed ? "justify-center px-2" : ""
          }`}
        >
          <PlusCircle className="w-5 h-5 shrink-0" />
          {!collapsed && <span>Add</span>}
        </button>
        {NAV_SECTIONS.map((section) => {
          const { href, label, icon: Icon, key } = section;
          const isActive = isSectionActive(section, pathname);
          const badge = key === "review" && reviewCount ? reviewCount : 0;
          return (
            <Link
              key={href}
              href={href}
              onClick={closeMobile}
              className={`
                flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors
                ${
                  isActive
                    ? "bg-[#4d4d4d] text-white"
                    : "text-gray-300 hover:bg-charcoal hover:text-white"
                }
                ${collapsed ? "justify-center px-2" : ""}
              `}
            >
              <span className="relative shrink-0">
                <Icon className="w-5 h-5" />
                {collapsed && badge > 0 && (
                  <span className="absolute -top-1 -right-1.5 h-2 w-2 rounded-full bg-[#50C878] ring-2 ring-[#3A3A3A]" />
                )}
              </span>
              {!collapsed && <span className="flex-1">{label}</span>}
              {!collapsed && badge > 0 && (
                <span
                  className="min-w-[1.5rem] rounded-full bg-[#50C878]/20 px-1.5 text-center text-xs font-semibold leading-5 tabular-nums text-[#50C878]"
                  title={`${badge} to categorize`}
                >
                  {badgeText(badge)}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      {/* Account */}
      <div className="p-3 border-t border-charcoal-dark shrink-0 space-y-1">
        {/*
          Settings is a section in the nav above; the address links there too.
          Sign-out stays here as well as on Settings → Account: this is the
          habit on desktop, and the sidebar doesn't exist in the installed PWA.
        */}
        {!collapsed && email && (
          <Link
            href="/settings"
            onClick={closeMobile}
            title={`${email} — settings`}
            className="block text-xs text-gray-400 px-3 pb-1 truncate hover:text-gray-200 transition-colors"
          >
            {email}
          </Link>
        )}
        <SignOutButton collapsed={collapsed} />
        {!collapsed && (
          <p className="text-xs text-gray-500 px-3">Stash v1</p>
        )}
      </div>
    </aside>
    </>
  );
}
