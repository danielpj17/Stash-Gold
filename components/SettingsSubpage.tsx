"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";

/**
 * The shell of one Settings page (/settings/account, /settings/email, …):
 * a Back to the Settings cards, the title, and the page's sections. Same
 * narrow centred column as New Expense and the cards page.
 */
export default function SettingsSubpage({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-2xl mx-auto">
        <div className="flex items-center gap-3">
          <Link
            href="/settings"
            title="Back to Settings"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white hover:bg-[#2d2d2d] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden />
            Settings
          </Link>
          <h1 className="text-xl font-semibold text-white">{title}</h1>
        </div>
        {children}
      </div>
    </DashboardLayout>
  );
}

/** One titled section on a Settings page, in the app's usual card chrome. */
export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
      <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark">
        <h2 className="text-white font-medium">{title}</h2>
        {description && <p className="text-xs text-gray-400 mt-0.5">{description}</p>}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}
