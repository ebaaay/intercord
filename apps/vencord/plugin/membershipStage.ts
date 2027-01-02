// What a signed-in member does in a stage: raise a hand, accept, invite others and
// send them back. docs/voice-chat.md describes the host's side. Runs in the main
// process, because the request carries the bearer.
import { createHash } from "node:crypto";

import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, UnauthorizedResponse } from "./chat";
import { type FeatureRequest, type FeatureSession, fields, requestTable, validMember } from "./membershipFeature";
import { channelNumber, numberOf } from "./membershipOnboarding";
import { RateLimitedResponse } from "./rateLimit";
import type { StageResult, StageStep } from "./stageCall";
import { record, snowflake } from "./validation";

const number = (value: unknown): value is string => {
    try {
        return !!snowflake(value);
    } catch {
        return false;
    }
};

const bodies = {
    raise: () => ({ request_to_speak_timestamp: new Date().toISOString() }),
    lower: () => ({ request_to_speak_timestamp: null }),
    speak: () => ({ suppress: false }),
    decline: () => ({ suppress: true }),
    invite: () => ({ suppress: false }),
    back: () => ({ suppress: true })
};

const routePattern = /^\/api\/v10\/guilds\/[1-9][0-9]{0,19}\/voice-states\/(@me|[1-9][0-9]{0,19})$/;

// The host knows no other guild than this community's own.
function allowed(path: string, body: unknown) {
    const user = !path.endsWith("\n") && routePattern.exec(path)?.[1];
    if (!user || !record(body) || !number(body.channel_id)) return false;
    if (fields("channel_id", "suppress")(body)) return typeof body.suppress === "boolean";
    const time = body.request_to_speak_timestamp;
    return user === "@me" && fields("channel_id", "request_to_speak_timestamp")(body) && (time === null || typeof time === "string");
}

export const stageRequests = requestTable({ method: "PATCH", allows: (_community, path, body) => allowed(path, body) });

/** The number that a host gives to a member whose Discord account it does not know. */
function userNumber(origin: string, community: string, member: string) {
    const digest = createHash("sha256").update(JSON.stringify(["intercord-id-v1", origin, community, "user", member])).digest();
    return String((digest.readBigUInt64BE() >> 11n) + 1n);
}

/** Whether the numbers that this file makes are the ones of the host. */
export const knowsNumbers = (origin: string, community: string, guildId: string | undefined) =>
    guildId !== undefined && guildId === numberOf(origin, community, "community", community);

// The view is not trusted with the form of what it sends.
function request({ id, origin }: FeatureSession, channelId: string, step: unknown): FeatureRequest | undefined {
    if (!record(step) || typeof step.do !== "string" || !Object.hasOwn(bodies, step.do)) return;
    const wish = step.do as keyof typeof bodies;
    const others = wish === "invite" || wish === "back";
    if (others && (!validMember(step.member) || step.discordId !== undefined && !number(step.discordId))) return;
    const user = !others ? "@me" : step.discordId ?? userNumber(origin, id, step.member as string);
    return {
        method: "PATCH", path: `/api/v10/guilds/${numberOf(origin, id, "community", id)}/voice-states/${user}`,
        body: { channel_id: channelNumber(origin, id, channelId), ...bodies[wish]() }, limit: 1024,
        // The host waits for the end of the audio.
        endsVoice: true
    };
}

export function createStage(session: FeatureSession) {
    return async function stage(memberId: string, channelId: string, step: StageStep): Promise<StageResult> {
        if (!session.currentMember(memberId)) return { state: "unauthorized" };
        const wanted = request(session, channelId, step);
        if (!wanted) return { state: "invalid" };
        try {
            const response = session.send(wanted);
            if (!response) {
                session.stop("expired");
                return { state: "unauthorized" };
            }
            const answer = await response;
            return { state: record(answer) && answer.voice === "closing" ? "closing" : answer === undefined ? "done" : "unclear" };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                session.stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NotFoundResponse) return { state: "gone" };
            if (error instanceof NonceConflict) return { state: "full" };
            if (error instanceof RateLimitedResponse) return { state: "limited" };
            if (error instanceof InvalidResponse || error instanceof BadRequestResponse) return { state: "invalid" };
            return { state: "unclear" };
        }
    };
}
