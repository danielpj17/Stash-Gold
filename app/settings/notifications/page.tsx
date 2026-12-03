"use client";

import NotificationsPanel from "@/components/NotificationsPanel";
import SettingsSubpage, { SettingsSection } from "@/components/SettingsSubpage";

/** Settings → Notifications. Per person (actorId), like the devices it lists. */
export default function NotificationsSettingsPage() {
  return (
    <SettingsSubpage title="Notifications">
      <SettingsSection
        title="Notifications"
        description="Get asked to categorize card-alert purchases on your phone. Yours alone — your partner sets their own."
      >
        <NotificationsPanel />
      </SettingsSection>
    </SettingsSubpage>
  );
}
