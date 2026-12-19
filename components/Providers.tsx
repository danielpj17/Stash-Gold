"use client";

import type { Session } from "next-auth";
import { SessionProvider } from "next-auth/react";
import { MonthProvider } from "@/contexts/MonthContext";
import { RefreshProvider } from "@/contexts/RefreshContext";
import { AccountsProvider } from "@/contexts/AccountsContext";
import { CategoriesProvider } from "@/contexts/CategoriesContext";
import { ExpensesDataProvider } from "@/contexts/ExpensesDataContext";
import NotificationNavigator from "@/components/NotificationNavigator";
import { StashDialogHost } from "@/components/StashDialog";

export default function Providers({
  children,
  session,
  initialMonth,
}: {
  children: React.ReactNode;
  session: Session | null;
  /** This month when the page was rendered; see MonthProvider. */
  initialMonth: string;
}) {
  return (
    // The session is seeded from the server layout, and it lasts 90 days, so
    // there is nothing worth refetching — and each refetch would be a DB round
    // trip on the free tier.
    <SessionProvider session={session} refetchInterval={0} refetchOnWindowFocus={false}>
      <NotificationNavigator />
      {/* Stash's own alert/confirm (stashAlert / stashConfirm). */}
      <StashDialogHost />
      <MonthProvider initialMonth={initialMonth}>
        <RefreshProvider>
          <AccountsProvider>
            <CategoriesProvider>
              <ExpensesDataProvider>{children}</ExpensesDataProvider>
            </CategoriesProvider>
          </AccountsProvider>
        </RefreshProvider>
      </MonthProvider>
    </SessionProvider>
  );
}
