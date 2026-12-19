"use client";

import CategoriesPanel from "@/components/CategoriesPanel";
import SettingsSubpage, { SettingsSection } from "@/components/SettingsSubpage";

/** Settings → Categories. Per household (userId), like the budget itself. */
export default function CategoriesSettingsPage() {
  return (
    <SettingsSubpage title="Categories">
      <SettingsSection
        title="Budget categories"
        description="Yours to name, color and order. Everyone sharing this Stash sees the same list."
      >
        <CategoriesPanel />
      </SettingsSection>
    </SettingsSubpage>
  );
}
