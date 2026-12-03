"use client";

import Link from "next/link";
import BankConnectionsPanel from "@/components/BankConnectionsPanel";
import SettingsSubpage, { SettingsSection } from "@/components/SettingsSubpage";

/**
 * Settings → Bank connections (Plaid). Plaid's OAuth return page
 * (/plaid/oauth) comes back here.
 */
export default function BankConnectionsSettingsPage() {
  return (
    <SettingsSubpage title="Bank connections">
      <SettingsSection
        title="Bank connections"
        description={
          <>
            Fill in what alert emails miss with each bank&apos;s posted transactions, through Plaid.{" "}
            <Link href="/sync-status" className="text-[#50C878] hover:brightness-110">
              Sync status
            </Link>
          </>
        }
      >
        <BankConnectionsPanel />
      </SettingsSection>
    </SettingsSubpage>
  );
}
