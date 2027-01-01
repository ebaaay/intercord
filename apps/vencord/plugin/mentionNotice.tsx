// Shows a mention through Discord's own notifications, on this device only.
import { getUserSettingLazy } from "@api/UserSettings";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import { RelationshipStore, SelfPresenceStore, StreamerModeStore } from "@webpack/common";

import type { Message } from "./chat";
import { discordText } from "./discordText";
import { namedText, type Names } from "./mentions";
import { askForPlace } from "./openPlace";

interface Shown { notification?: { close(): void; }; }
const discord: {
    showNotification(icon: string | undefined, title: string, body: string, tracking: object, options: object): Promise<Shown | undefined>;
    playNotificationSound(sound: string, volume: number): void;
} = findByPropsLazy("showNotification", "playNotificationSound");
const preferences: { getDesktopType(): string; isSoundDisabled(sound: string): boolean; } = findStoreLazy("NotificationSettingsStore");
const family: { isCurrentUserInRestrictedHours(): boolean; } = findStoreLazy("FamilyCenterStore");
const quietMode = getUserSettingLazy<boolean>("notifications", "quietMode")!;

// Discord's sound and volume for a new message.
const SOUND = "message1", VOLUME = 0.4;
// Windows drops a notification that is too long.
const MAX_BODY = 500;

interface Alert { accountId: string; address: string; channel: string; number: bigint; close(): void; }
const alerts = new Set<Alert>();

function closeWhere(over: (alert: Alert) => boolean) {
    for (const alert of [...alerts]) if (over(alert)) alert.close();
}

// The member signed out, left, or changed the account. Without an address, all communities.
export function dropAlerts(accountId?: string, address?: string) {
    closeWhere(alert => (accountId === undefined || alert.accountId === accountId) && (address === undefined || alert.address === address));
}

export function keepAlertsOf(accountId?: string) {
    closeWhere(alert => alert.accountId !== accountId);
}

export function closeReadAlerts(accountId: string, address: string, isRead: (channel: string, number: bigint) => boolean) {
    closeWhere(alert => alert.accountId === accountId && alert.address === address && isRead(alert.channel, alert.number));
}

// A name must not break the line or turn the rest of the title around.
const line = (name: string) => name.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, "");

export function noticeText({ content, attachments, stickers }: Pick<Message, "content" | "attachments" | "stickers">, names: Names) {
    const filename = attachments?.[0]?.filename, stickerName = stickers?.[0].name;
    if (!content && stickerName) return discordText("zY4v1B", "Sent a sticker: " + stickerName, { stickerName });
    if (!content && filename) return discordText("51OkwL", "Uploaded " + filename, { filename });
    const text = Array.from(namedText(content, names).replace(/\|\|[^]+?\|\|/g, "(spoiler)"));
    return text.length > MAX_BODY ? text.slice(0, MAX_BODY - 1).join("") + "…" : text.join("");
}

// What Discord asks before it alerts. If a build no longer answers, there is no alert.
function allowance(author?: string): { notification?: boolean; sound?: boolean; perceived?: boolean; } {
    try {
        if (SelfPresenceStore.getStatus() === "dnd" || quietMode.getSetting() || family.isCurrentUserInRestrictedHours() ||
            author && RelationshipStore.isBlockedOrIgnored(author)) return {};
        const notification = preferences.getDesktopType() !== "NEVER", sound = !preferences.isSoundDisabled(SOUND);
        return {
            notification, sound, perceived: notification && !StreamerModeStore.disableNotifications || sound && !StreamerModeStore.disableSounds
        };
    } catch {
        return {};
    }
}

// Whether a mention would show or sound now.
export const mayAlert = () => !!allowance().perceived;

export function showMention({ accountId, address, community, channel, author, number, message, names, icon }: {
    accountId: string; address: string; community: string; channel: { id: string; name: string; };
    author: { name: string; discordId?: string; }; number: bigint; message: Message; names: Names; icon?: string;
}) {
    const { notification, sound } = allowance(author.discordId);
    if (!notification) {
        try {
            if (sound) discord.playNotificationSound(SOUND, VOLUME);
        } catch { /* As above. */ }
        return;
    }
    // As in Discord, a channel has one open alert.
    closeWhere(alert => alert.accountId === accountId && alert.address === address && alert.channel === channel.id);
    let shown: Shown | undefined, closed = false;
    const alert: Alert = {
        accountId, address, channel: channel.id, number,
        close() {
            closed = true;
            alerts.delete(alert);
            shown?.notification?.close();
        }
    };
    alerts.add(alert);
    // No tracking, no link and no user: Discord would send the first to its servers.
    // Its own check of streamer mode is in here.
    void (async () => discord.showNotification(icon, `${line(author.name)} (#${line(channel.name)}, ${line(community)})`, noticeText(message, names), {}, {
        omitViewTracking: true, omitClickTracking: true, isUserAvatar: false, tag: `intercord ${address} ${channel.id} ${message.id}`,
        sound: sound ? SOUND : undefined, volume: VOLUME,
        onClick() {
            if (!closed) askForPlace({ accountId, address, channel: channel.id });
            alert.close();
        }
    }))().then(result => {
        shown = result;
        if (closed) shown?.notification?.close();
        else if (!shown) alerts.delete(alert);
    }).catch(() => { alerts.delete(alert); });
}
