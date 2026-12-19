"use client";

import Link from "next/link";
import { SlidersHorizontal } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import CategorizeQueue from "@/components/CategorizeQueue";
import { ReviewTabs } from "@/components/SectionTabs";

/**
 * Categorize (To categorize, plan §5.10): the Review section's first page, beside
 * Reconcile (`ReviewTabs`). Review is a tab in the sidebar and the installed
 * app's bottom bar, with the waiting count as its badge; push notifications
 * and the Budget banner also open it.
 */
export default function CategorizePage() {
  return (
    <DashboardLayout>
      {/* The switch spans the full width, as on Reconcile, so it stays put
          when you change pages; the list below keeps its narrow column. */}
      <div className="space-y-4">
        <ReviewTabs />
        <div className="space-y-4 max-w-2xl mx-auto">
          <div className="flex items-start gap-3">
            <h1 className="sr-only">Categorize</h1>
            <p className="flex-1 min-w-0 text-xs text-gray-400">
              Purchases from card alerts that need a category. A guessed category already counts in its
              budget bar, marked <span className="text-yellow-200/90">unconfirmed</span>, until someone
              picks.
            </p>
            <Link
              href="/rules"
              title="Merchant rules"
              className="shrink-0 inline-flex items-center gap-1.5 text-sm text-gray-400 hover:text-[#50C878] transition-colors"
            >
              <SlidersHorizontal className="w-4 h-4" />
              Rules
            </Link>
          </div>
          <CategorizeQueue />
        </div>
      </div>
    </DashboardLayout>
  );
}
