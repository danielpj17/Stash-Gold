"use client";

import Link from "next/link";
import DashboardLayout from "@/components/DashboardLayout";
import ExpenseForm from "@/components/ExpenseForm";

/**
 * The expense form as a page, kept for old links, bookmarks and guides. The
 * app's own way in is ＋ (sidebar and bottom bar), which opens the same
 * `ExpenseForm` over the current page. The Transfer and Categorize rows and
 * the gear into Settings that used to live here moved into ＋ and the tabs.
 */
export default function NewExpensePage() {
  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-2xl mx-auto">
        <h1 className="text-xl font-semibold text-white">New Expense</h1>
        <div className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
          <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark">
            <h2 className="text-white font-medium">Add transaction</h2>
          </div>
          <div className="p-6">
            <ExpenseForm
              secondary={
                <Link
                  href="/"
                  className="px-4 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-300 hover:text-white hover:border-accent/50 transition-colors"
                >
                  View Budget
                </Link>
              }
            />
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
