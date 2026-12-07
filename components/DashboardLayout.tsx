"use client";

import { Menu } from "lucide-react";
import Sidebar from "./Sidebar";
import BottomNav from "./BottomNav";
import PlaidRefreshOnOpen from "./PlaidRefreshOnOpen";
import PullToRefresh from "./PullToRefresh";
import CategorizeReturnTracker from "./CategorizeReturnTracker";
import { SidebarProvider, useSidebar } from "@/contexts/SidebarContext";
function DashboardContent({ children }: { children: React.ReactNode }) {
  const { collapsed, toggleMobile } = useSidebar();
  return (
    <div className="min-h-screen flex">
      <Sidebar />
      <main
        className={`flex-1 flex flex-col min-w-0 pl-0 ${collapsed ? "lg:pl-[72px]" : "lg:pl-64"} standalone:!pl-0`}
        style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
      >
        <div className="lg:hidden standalone:hidden flex items-center p-2 border-b border-charcoal-dark shrink-0">
          <button
            type="button"
            onClick={toggleMobile}
            className="p-2 rounded-lg text-gray-400 hover:text-[#50C878] hover:bg-charcoal transition-colors"
            aria-label="Open menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>
        {/* Installed app only: iOS 26 draws its own scroll-edge blur under the
            status bar, reaching a little past it. This nudges the page title
            and first boxes clear of it at rest; the blur still fades content
            as it scrolls up. The browser has no such blur, so no space there. */}
        <div aria-hidden className="hidden standalone:block h-2 shrink-0" />
        <div className="flex-1 p-4 md:p-6 overflow-auto standalone:pb-24">{children}</div>
      </main>
      <BottomNav />
      {/* Opening Stash asks Plaid to check the banks now. */}
      <PlaidRefreshOnOpen />
      {/* The installed app's pull-down-to-reload; renders nothing on the web. */}
      <PullToRefresh />
      {/* Remembers this page so Categorize's Back can return to it. */}
      <CategorizeReturnTracker />
    </div>
  );
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <SidebarProvider>
      <DashboardContent>{children}</DashboardContent>
    </SidebarProvider>
  );
}
