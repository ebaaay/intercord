import { ChannelsPage } from "./ChannelsPage";
import { CommunityOverview } from "./CommunityOverview";
import { RoleSettings } from "./RoleSettings";
import type { SettingsSection } from "./SettingsParts";

// In the order in which the window lists them. See SettingsScreen.tsx.
export const settingsSections: SettingsSection[] = [
    {
        id: "overview", label: "Overview", page: CommunityOverview,
        offered: server => !!server.can?.manageCommunity
    },
    { id: "roles", label: "Roles", page: RoleSettings, offered: server => !!server.can?.manageRoles },
    { id: "channels", label: "Channels", page: ChannelsPage, offered: server => !!server.can?.manageChannels }
];
