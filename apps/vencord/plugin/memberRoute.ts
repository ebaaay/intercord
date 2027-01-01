// How a signed-in member reaches the sign-in service and a community's host.
// The public route below is the only one in an ordinary build.
import type https from "node:https";
import type { LookupFunction } from "node:net";

import { identify } from "./desktopIdentity";
import type { MemberLiveHandlers, MemberLiveSocket, Sender } from "./desktopMembership";
import { encodeBody, memberSocket, publicLookup, requestJson, TIMEOUT_MS } from "./hostTransport";
import type { WireFormat } from "./identityWire";
import type { Profile } from "./memberProfile";
import { ENDS_VOICE_MS, type MemberRequest, voiceHeader } from "./membershipFeature";
import { httpsOrigin } from "./protocol";
import type { VoiceSocket, VoiceSocketHandlers } from "./voiceBridge";
import { voiceSocket } from "./voiceTransport";

// A signed profile to hand to the host with the proof, and what it says.
export type SignedProfile = { statement: string; shares: Profile; };
type Identity = { memberId: string; proof: string; format: WireFormat; discordId?: string; profile?: SignedProfile; };

export interface MemberRoute {
    // The sign-in service to name before the person starts. Only the public
    // route has one.
    issuer?: string;
    configured: (domain: string) => boolean;
    // Whether this host relies on the sign-in service this route uses.
    trusts: (origin: string, issuer: string | undefined) => boolean;
    // `sender` is the window that asked, as Electron reported it. `accountId` is
    // the app's Discord account, as its page reported it.
    identify: (target: { origin: string; id: string; }, signal: AbortSignal, by: { sender: Sender; accountId: string; }) => Promise<Identity>;
    request: (origin: string, request: MemberRequest) => Promise<unknown>;
    watch: (origin: string, path: string, credential: string, signal: AbortSignal,
        handlers: MemberLiveHandlers) => MemberLiveSocket;
    voice: (origin: string, path: string, credential: string, signal: AbortSignal, handlers: VoiceSocketHandlers) => VoiceSocket;
    // Decides which TURN addresses of a host the page may use.
    turnLookup: LookupFunction;
}

type PairingBrowser = Pick<typeof import("./pairingBrowser"), "openPairing" | "forgetCode" | "confirmAccount">;

function unavailable(): never {
    throw new Error("No member route");
}

export const noMemberRoute: MemberRoute = {
    configured: () => false,
    trusts: () => false,
    identify: async () => unavailable(),
    request: async () => unavailable(),
    watch: unavailable,
    voice: unavailable,
    turnLookup: unavailable
};

// Port 443 with ordinary public certificate checks. publicLookup is the only
// resolver this connection uses, so it connects to the addresses it checked.
function publicRequest(origin: string, request: MemberRequest) {
    const { path, method, credential, limit = 16 * 1024 } = request;
    const { hostname } = new URL(httpsOrigin(origin));
    const body = encodeBody(request);
    const signal = AbortSignal.any([request.signal, request.upload?.signal ?? AbortSignal.timeout(request.endsVoice ? ENDS_VOICE_MS : TIMEOUT_MS)]);
    signal.throwIfAborted();
    const options: https.RequestOptions = {
        path, method, hostname, port: 443, lookup: publicLookup, agent: false, rejectUnauthorized: true, signal,
        headers: {
            Accept: "application/json",
            // A large directory shrinks to less than half. Answers that could hold a
            // secret are never packed, because their size would tell about it.
            ...method === "GET" && /\/directory(?:\?|$)/.test(path) && { "Accept-Encoding": "gzip" },
            ...credential && { Authorization: `Bearer ${credential}` },
            ...request.profile !== undefined && { "Intercord-Profile": request.profile },
            ...voiceHeader(request),
            ...body && { "Content-Type": body.type, "Content-Length": Buffer.byteLength(body.content) }
        }
    };
    return requestJson(options, signal, limit, body?.content, credential, true, request.upload?.moved);
}

function pinned(value: unknown) {
    try {
        return value === undefined ? undefined : httpsOrigin(value);
    } catch {
        return undefined;
    }
}

export function createMemberRoute(origin: string | undefined, browser: PairingBrowser): MemberRoute {
    const issuer = pinned(origin);
    if (!issuer) return noMemberRoute;
    // The sign-in service must never double as a host. It would receive bearers.
    const host = (target: string) => target === issuer ? unavailable() : target;
    return {
        issuer,
        configured: () => true,
        trusts: (target, named) => named === issuer && target !== issuer,
        async identify({ origin, id }, signal, { sender, accountId }) {
            const operator = host(origin);
            let copied: string | undefined;
            let person;
            try {
                person = await identify({ origin: operator, id, issuer }, (path, body, signal, profile) =>
                    publicRequest(issuer, { path, body, method: "POST", signal, profile }), (code, signal) => {
                    copied = code;
                    return browser.openPairing({ issuer, operator, code }, signal, sender);
                }, signal);
            } finally {
                // However it ended, the code is spent.
                if (copied) await browser.forgetCode(copied).catch(() => {});
            }
            if (!person.discordId) throw new Error("Unknown account");
            // The proof lasts a minute, so a later answer would not help.
            await browser.confirmAccount({ operator, signedIn: person.discordId, current: accountId },
                AbortSignal.any([signal, AbortSignal.timeout(60_000)]), sender);
            return person;
        },
        request: async (target, options) => publicRequest(host(target), options),
        watch(target, path, credential, signal, handlers) {
            const { hostname } = new URL(httpsOrigin(host(target)));
            return memberSocket(`wss://${hostname}${path}`, {
                lookup: publicLookup, headers: { Authorization: `Bearer ${credential}` }
            }, signal, handlers);
        },
        voice(target, path, credential, signal, handlers) {
            const { hostname } = new URL(httpsOrigin(host(target)));
            return voiceSocket(`wss://${hostname}${path}`, {
                lookup: publicLookup, headers: { Authorization: `Bearer ${credential}` }
            }, signal, handlers);
        },
        turnLookup: publicLookup
    };
}
