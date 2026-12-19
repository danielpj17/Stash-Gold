"use client";

import Link from "next/link";
import { Bell, ChartPie, ChevronRight, Landmark, Mail, Smartphone, Store, Tags, UserRound } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";

/**
 * Settings — one card per section, each opening its own page:
 * Account (name, sharing, sign-out), Categorize, Budget categories, Merchant rules,
 * Notifications, Bank connections, Email sync and the iOS Shortcut. Two
 * columns on a wide screen, one on a phone, read left to right then down, all
 * the same size.
 *
 * Email sync and Notifications were added deliberately with the email
 * transaction sync work (plan C22); Bank connections with the Plaid feed
 * (docs/plaid-setup.md); /CLAUDE.md records both. Merchant rules keep their
 * own page (/rules); the card links straight to it.
 *
 * One of the four sections: a tab in the installed app's bottom bar and an
 * item in the sidebar. The bottom bar is the installed app's only way here
 * (`Sidebar` is `standalone:hidden`), so Settings must keep its tab.
 *
 * Sign-out is on the Account page and in the sidebar on purpose: the sidebar
 * is the habit on desktop, and it doesn't exist in the PWA. Both go through
 * `SignOutButton` so the client-cache purge can't be forgotten in one.
 *
 * (An earlier `/settings` route existed for account management and was removed;
 * accounts still live under Reconcile → Accounts. This one is not that page.)
 */
const CARDS: Array<{ href: string; title: string; blurb: string; icon: LucideIcon }> = [
  {
    href: "/settings/account",
    title: "Account",
    blurb: "Your name, who shares this Stash, and sign out.",
    icon: UserRound,
  },
  {
    href: "/categorize",
    title: "Categorize",
    blurb: "Purchases from alerts and the bank feed waiting for a category.",
    icon: Tags,
  },
  {
    href: "/settings/categories",
    title: "Budget Categories",
    blurb: "Add, rename, reorder, archive or delete your categories.",
    icon: ChartPie,
  },
  {
    href: "/rules",
    title: "Merchant Rules",
    blurb: "How each store's purchases get filed, and names for money coming in.",
    icon: Store,
  },
  {
    href: "/settings/notifications",
    title: "Notifications",
    blurb: "Get asked about new purchases on this device, per account.",
    icon: Bell,
  },
  {
    href: "/settings/bank-connections",
    title: "Bank Connections",
    blurb: "Banks and brokerages linked through Plaid.",
    icon: Landmark,
  },
  {
    href: "/settings/email",
    title: "Email Sync",
    blurb: "Bank, card and Venmo alert emails turned into transactions.",
    icon: Mail,
  },
  {
    href: "/settings/shortcut",
    title: "iOS Shortcut",
    blurb: "Log an expense from your phone without opening the app.",
    icon: Smartphone,
  },
];

export default function SettingsPage() {
  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-3xl mx-auto">
        {/* A section of its own (sidebar and bottom bar), so no Back. */}
        <h1 className="text-xl font-semibold text-white">Settings</h1>

        {/* auto-rows-fr: every card as tall as the tallest, in both layouts. */}
        <div className="grid grid-cols-1 md:grid-cols-2 auto-rows-fr gap-4">
          {CARDS.map(({ href, title, blurb, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className="group h-full flex items-center gap-4 rounded-xl bg-[#252525] border border-charcoal-dark px-4 py-5 hover:bg-[#2c2c2c] hover:border-gray-600 transition-colors"
            >
              <span className="shrink-0 w-10 h-10 rounded-lg bg-[#50C878]/10 flex items-center justify-center">
                <Icon className="w-5 h-5 text-[#50C878]" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-white font-medium">{title}</span>
                <span className="block text-xs text-gray-400 mt-0.5">{blurb}</span>
              </span>
              <ChevronRight className="w-4 h-4 shrink-0 text-gray-500 group-hover:text-gray-300" aria-hidden />
            </Link>
          ))}
        </div>
      </div>
    </DashboardLayout>
  );
}
