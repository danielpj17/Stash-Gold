"use client";

import Link from "next/link";
import EmailSyncPanel from "@/components/EmailSyncPanel";
import SettingsSubpage, { SettingsSection } from "@/components/SettingsSubpage";

/**
 * Settings → Email sync: mode, the poller key, links to Email activity
 * (/settings/email-sync — an older route, hence the different name),
 * Categorize and Merchant rules.
 */
export default function EmailSyncSettingsPage() {
  return (
    <SettingsSubpage title="Email sync">
      <SettingsSection
        title="Email sync"
        description={
          <>
            Turn bank, card and Venmo alert emails into transactions automatically.{" "}
            <Link href="/sync-status" className="text-[#50C878] hover:brightness-110">
              Sync status
            </Link>
          </>
        }
      >
        <EmailSyncPanel />
      </SettingsSection>
    </SettingsSubpage>
  );
}
