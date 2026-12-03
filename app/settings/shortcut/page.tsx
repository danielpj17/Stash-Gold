"use client";

import SettingsSubpage from "@/components/SettingsSubpage";
import ShortcutSetupCard from "@/components/ShortcutSetupCard";

/** Settings → iOS Shortcut: the setup card, already open. */
export default function ShortcutSettingsPage() {
  return (
    <SettingsSubpage title="iOS Shortcut">
      <ShortcutSetupCard alwaysOpen />
    </SettingsSubpage>
  );
}
