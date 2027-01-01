import type { PluginNative } from "@utils/types";

import { createWebClient } from "./webClient";
import { webHost } from "./webHost";
import { watchWebLive } from "./webLive";

type Desktop = PluginNative<typeof import("./native")>;
const desktop = VencordNative.pluginHelpers?.Intercord as Desktop | undefined;
function browserApi() {
    const client = createWebClient(webHost);
    return {
        ...client,
        // Reserve the desktop visit argument so both transports receive the same cursor.
        history(address: string, origin: string, id: string, channel: string, _visit?: string, cursor?: string) {
            return client.history(address, origin, id, channel, cursor);
        }
    };
}
export const api = desktop?.community ? desktop : browserApi();
export const configured = !!desktop?.community || !!webHost;

// The web extension uses a credential-free fetch stream.
export const webLive = !desktop?.community && webHost ? watchWebLive.bind(null, webHost) : undefined;
export const live = desktop?.watch ? desktop : undefined;
export const directoryLive = desktop?.watchDirectory ? desktop : undefined;
export const messageLive = desktop?.watchMessages ? desktop : undefined;
// Forum routes require a member visit; the credential-free browser client stays read-only.
export const forum = desktop?.forumList ? desktop : undefined;
export const privateThreads = desktop?.threadMembers ? desktop : undefined;
export const attachmentApi = desktop?.attachmentUpload ? desktop : undefined;

export const memberPolls = desktop?.pollVote ? desktop : undefined;
export const memberPins = desktop?.pins ? desktop : undefined;
export const memberSearch = desktop?.memberSearch;
export const expressionsApi = desktop?.expressions ? desktop : undefined;
export const desktopIcon = desktop?.communityIcon;
export const voiceNative = desktop?.voiceStart ? desktop : undefined;
export const membership = desktop?.observe ? desktop : undefined;
export type { MembershipObservation, MembershipStatus } from "./desktopMembership";
export type { OwnershipConsent, OwnershipState, OwnershipTransfer } from "./membershipOwnership";
export type { Invite, InviteCreated, InviteList, InviteRevoked } from "./membershipInvites";
export type { TimeoutEntry, TimeoutState } from "./membershipModeration";
