// How a signed-in member reaches the sign-in service and a community's host.
// An ordinary build has no route yet, so it has no member sign-in.
import type { MemberLiveHandlers, MemberLiveSocket } from "./desktopMembership";
import type { WireFormat } from "./identityWire";
import type { MemberRequest } from "./membershipFeature";

type Identity = { memberId: string; proof: string; format: WireFormat; discordId?: string; };

export interface MemberRoute {
    configured: (domain: string) => boolean;
    identify: (target: { origin: string; id: string; }, signal: AbortSignal) => Promise<Identity>;
    request: (origin: string, request: MemberRequest) => Promise<unknown>;
    watch: (origin: string, path: string, credential: string, signal: AbortSignal,
        handlers: MemberLiveHandlers) => MemberLiveSocket;
}

function unavailable(): never {
    throw new Error("No member route");
}

export const noMemberRoute: MemberRoute = {
    configured: () => false,
    identify: async () => unavailable(),
    request: async () => unavailable(),
    watch: unavailable
};
