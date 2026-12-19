"use client";

import Link from "next/link";
import { SlidersHorizontal } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import CategorizeQueue from "@/components/CategorizeQueue";
import { ReviewTabs, SectionHeader } from "@/components/SectionTabs";

/**
 * Categorize (To categorize, plan §5.10): the Review section's first page, beside
 * Reconcile (`ReviewTabs`). Review is a tab in the sidebar and the installed
 * app's bottom bar, with the waiting count as its badge; push notifications
 * and the Budget banner also open it.
 */
export default function CategorizePage() {
  return (
    <DashboardLayout>
      {/* The title row lives in the list's centred column, which shares the
          content area's centre, so the switch lands where Reconcile's does. */}
      <div className="space-y-4 max-w-2xl mx-auto">
        <SectionHeader
          tabs={<ReviewTabs />}
          left={<h1 className="text-2xl font-semibold text-white">Categorize</h1>}
          right={
            <Link
              href="/rules"
              title="Merchant rules"
              className="inline-flex items-center gap-1.5 text-sm text-gray-400 hover:text-[#50C878] transition-colors"
            >
              <SlidersHorizontal className="w-4 h-4" />
              Rules
            </Link>
          }
        />
        <p className="text-xs text-gray-400">
          Purchases from card alerts that need a category. A guessed category already counts in its
          budget bar, marked <span className="text-yellow-200/90">unconfirmed</span>, until someone
          picks.
        </p>
        <CategorizeQueue />
      </div>
    </DashboardLayout>
  );
}
