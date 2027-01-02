// What a signed-in feature file gets from desktopMembership.ts, and the helpers
// feature files share. To add a feature:
// 1. Create membership<Name>.ts with its requestTable and a
//    create<Name>(session: FeatureSession) that returns its operations.
// 2. Add the table to memberRequests in membershipRequests.ts. Leave
//    chatClientRequests alone unless chat.ts itself builds the request.
// 3. Create it beside the others in session() in desktopMembership.ts, add the
//    calls that native.ts needs, and export those from native.ts.
// 4. Add an example of each request to test/membershipRequestCases.mjs. The
//    tests derive the refused variants from it.
// Import siblings as "./name" only. The core adds the bearer, the origin and
// the timeout, so a feature must never ask for them.
import type { MembershipStatus } from "./desktopMembership";
import type { Transfer } from "./uploads";
import { record } from "./validation";

export type MemberRequest = {
    path: string;
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    body?: object;
    credential?: string;
    limit?: number;
    signal: AbortSignal;
    // Set for an upload, whose own signal replaces the usual time limit.
    upload?: Transfer;
    // The `Intercord-Profile` header of a sign-in request.
    profile?: string;
    // Set for a change that can end a voice call. The host may say that its audio has not
    // ended yet, and waits for that before it answers.
    endsVoice?: true;
};

// The host's five seconds for the change, two for the end of the audio, and the way there and back.
export const ENDS_VOICE_MS = 9000;
export const voiceHeader = ({ endsVoice }: Pick<MemberRequest, "endsVoice">) => endsVoice && { "Intercord-Voice": "1" };

export type FeatureRequest = Omit<MemberRequest, "credential" | "signal" | "upload" | "profile"> & {
    // A feature can shorten the native request lifetime.
    signal?: AbortSignal;
    // An upload may take minutes. It has this name instead of the usual time limit.
    upload?: string;
};

export type RequestRule = {
    method: MemberRequest["method"];
    allows: (communityId: string, path: string, body: unknown) => boolean;
};

export type FeatureSession = {
    id: string;
    origin: string;
    base: string;
    status: () => MembershipStatus;
    stop: (reason: "expired" | "failed" | "disconnected") => void;
    // False, with the session ended, unless this member is still signed in.
    currentMember: (memberId: string) => boolean;
    // Sends one request from the feature's own table. Undefined means the
    // session has no usable bearer.
    send: (request: FeatureRequest) => Promise<unknown> | undefined;
};

// Frozen here, not in membershipRequests.ts, because feature files load first
// and could otherwise add a rule to another feature's table.
export function requestTable(...rules: RequestRule[]): readonly RequestRule[] {
    return Object.freeze(rules.map(rule => Object.freeze(rule)));
}

// One exact path below /v1/communities/{id}. Queries and extra segments fail.
export function route(method: RequestRule["method"], suffix: string, validBody: (body: unknown) => boolean): RequestRule {
    return {
        method,
        allows: (communityId, path, body) => path === "/v1/communities/" + communityId + suffix && validBody(body)
    };
}

export function noBody(body: unknown) {
    return body === undefined;
}

// Exactly these fields. The feature validates the values before it sends them.
export function fields(...names: string[]) {
    return (body: unknown) => record(body) && Object.keys(body).length === names.length &&
        names.every(name => Object.hasOwn(body, name));
}

export function validMember(value: unknown): value is string {
    return typeof value === "string" && /^m_[A-Za-z0-9_-]{43}$/.test(value);
}

export function validGeneration(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 9_007_199_254_740_991;
}

export function validRevision(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 9_007_199_254_740_991;
}

export function validRequestId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
