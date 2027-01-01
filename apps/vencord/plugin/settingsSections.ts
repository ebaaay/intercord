import { AutoModPage } from "./AutoModPage";
import { AuditLogPage } from "./AuditLogPage";
import { BansPage } from "./BansPage";
import { ChannelsPage } from "./ChannelsPage";
import { CommunityOverview } from "./CommunityOverview";
import { EmojiPage } from "./EmojiPage";
import { OnboardingPage } from "./OnboardingPage";
import { RolesPage } from "./RolesPage";
import type { SettingsSection } from "./SettingsParts";
import { StickersPage } from "./StickersPage";

// In the order in which the window lists them. See SettingsScreen.tsx.
export const settingsSections: SettingsSection[] = [
    {
        id: "overview", label: "Overview", page: CommunityOverview,
        offered: server => !!server.can?.manageCommunity
    },
    { id: "channels", label: "Channels", page: ChannelsPage, offered: server => !!server.can?.manageChannels },
    { id: "roles", label: "Roles", page: RolesPage, closeOnRevoke: true, offered: server => !!server.memberRoles && !!server.can?.editRoles },
    {
        id: "emoji", label: "Emoji", page: EmojiPage, closeOnRevoke: true,
        offered: server => !!server.expressions?.emoji && !!(server.can?.createExpressions || server.can?.manageExpressions)
    },
    {
        id: "stickers", label: "Stickers", page: StickersPage, closeOnRevoke: true,
        offered: server => !!server.expressions?.stickers && !!(server.can?.createExpressions || server.can?.manageExpressions)
    },
    // The unsaved text stays to be copied if the right goes.
    { id: "onboarding", label: "Onboarding", page: OnboardingPage, offered: server => !!server.onboarding && !!server.can?.manageCommunity && !!server.can.editRoles },
    { id: "automod", label: "AutoMod", page: AutoModPage, offered: server => !!server.autoModeration && !!server.can?.manageCommunity },
    { id: "bans", label: "Bans", page: BansPage, offered: server => !!server.can?.ban },
    { id: "audit-log", label: "Audit Log", page: AuditLogPage, closeOnRevoke: true, offered: server => !!server.auditLog && !!server.can?.viewAuditLog }
];
