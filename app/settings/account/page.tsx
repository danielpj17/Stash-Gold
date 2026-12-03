"use client";

import { useSession } from "next-auth/react";
import HouseholdPanel from "@/components/HouseholdPanel";
import SettingsSubpage, { SettingsSection } from "@/components/SettingsSubpage";
import SignOutButton from "@/components/SignOutButton";

/**
 * Settings → Account: your name and who shares this Stash (HouseholdPanel —
 * the name field appears once someone else shares it), plus sign-out, which
 * is the PWA's only one (the sidebar doesn't exist there).
 */
export default function AccountSettingsPage() {
  const { data: session } = useSession();
  const email = session?.user?.email ?? "";

  return (
    <SettingsSubpage title="Account">
      <SettingsSection
        title="Name and sharing"
        description="Let someone else sign in with their own email and use this same budget."
      >
        <HouseholdPanel />
      </SettingsSection>

      <SettingsSection title="Sign in">
        <div className="space-y-3">
          {email && (
            <p className="text-sm text-gray-400 break-all">
              Signed in as <span className="text-gray-200">{email}</span>
            </p>
          )}
          <SignOutButton />
        </div>
      </SettingsSection>
    </SettingsSubpage>
  );
}
