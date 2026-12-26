import { CommunityOverview } from "./CommunityOverview";
import type { SettingsSection } from "./SettingsParts";

// In the order in which the window lists them. See SettingsScreen.tsx.
export const settingsSections: SettingsSection[] = [
    {
        id: "overview", label: "Overview", page: CommunityOverview,
        offered: server => !!server.can?.manageCommunity
    }
];
