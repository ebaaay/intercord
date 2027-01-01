// When a community that stayed signed in is over although no view is open.
import { membership } from "./api";
import { keepIconsOf } from "./CommunityIcon";
import { dropDrafts } from "./draftStore";
import { forgetInvite, keepInvitesOf } from "./inviteCodes";
import { dropAlerts, keepAlertsOf } from "./mentionNotice";
import { dropStarted } from "./onboardingState";
import { forgetUnreadBadges, keepUnreadBadgesOf } from "./unreadBadge";
import { voice } from "./voice";

// Undefined after logging out of Discord or switching the plugin off.
export function keepOnlyAccount(accountId?: string) {
    voice?.leaveIf(call => call.accountId !== accountId);
    membership?.account(accountId).catch(() => {});
    dropDrafts(place => place.accountId !== accountId);
    dropStarted(place => place.accountId !== accountId);
    keepIconsOf(accountId);
    keepInvitesOf(accountId);
    keepUnreadBadgesOf(accountId);
    keepAlertsOf(accountId);
}

// Ends the sign-in on this device, if there is one.
export async function forgetCommunity(address: string) {
    voice?.leaveIf(call => call.address === address);
    const told = membership?.forget(address).catch(() => {});
    dropDrafts(place => place.address === address);
    dropStarted(place => place.address === address);
    forgetInvite(address);
    forgetUnreadBadges(address);
    dropAlerts(undefined, address);
    await told;
}
