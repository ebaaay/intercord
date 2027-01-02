// The questions for new members and a member's own answers, as the member who is
// signed in. docs/onboarding.md describes the host's side.
import { createHash } from "node:crypto";

import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, RequirementsResponse, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { type FeatureRequest, type FeatureSession, fields, noBody, requestTable, type RequestRule, validRevision } from "./membershipFeature";
import { validEmoji } from "./membershipReactions";
import {
    type Answer, type AnswerEmoji, MAX_ANSWER_TEXT, MAX_ANSWER_TITLE, MAX_ANSWERS, MAX_CHANNELS, MAX_QUESTIONS, MAX_TITLE,
    type OnboardingAction, type OnboardingResult, parseOnboarding, parseOwn, type Question, type Setup, type Wishes
} from "./onboarding";
import { textProblem } from "./protocol";
import { RateLimitedResponse } from "./rateLimit";
import { record, snowflake } from "./validation";

// What the host takes, and as much back.
const QUESTIONS_LIMIT = 192 * 1024, ANSWERS_LIMIT = 16 * 1024;

const number = (value: unknown): value is string => {
    try {
        return !!snowflake(value);
    } catch {
        return false;
    }
};
const numbers = (value: unknown, max = MAX_CHANNELS): value is string[] =>
    Array.isArray(value) && value.length <= max && value.every(number) && new Set(value).size === value.length;
const shown = (value: unknown, max: number): value is string => typeof value === "string" && !textProblem(value, max);
const flags = (doc: Record<string, unknown>, ...names: string[]) => names.every(name => typeof doc[name] === "boolean");
// Exactly these fields, and some that may be left out.
const shape = (doc: unknown, needed: string[], optional: string[] = []): doc is Record<string, unknown> =>
    record(doc) && fields(...needed)(Object.fromEntries(Object.entries(doc).filter(([name]) => !optional.includes(name))));

const validAnswer = (doc: unknown) => shape(doc, ["title", "channel_ids"], ["id", "description", "emoji_id", "emoji_name"]) &&
    (doc.id === undefined || number(doc.id)) && shown(doc.title, MAX_ANSWER_TITLE) && numbers(doc.channel_ids) && doc.channel_ids.length > 0 &&
    (doc.description === undefined || shown(doc.description, MAX_ANSWER_TEXT)) &&
    (doc.emoji_id === undefined || number(doc.emoji_id) && doc.emoji_name === undefined) && (doc.emoji_name === undefined || validEmoji(doc.emoji_name));
const validQuestion = (doc: unknown) => shape(doc, ["type", "title", "single_select", "required", "in_onboarding", "options"], ["id"]) &&
    (doc.id === undefined || number(doc.id)) && (doc.type === 0 || doc.type === 1) && shown(doc.title, MAX_TITLE) &&
    flags(doc, "single_select", "required", "in_onboarding") && Array.isArray(doc.options) &&
    doc.options.length > 0 && doc.options.length <= MAX_ANSWERS && doc.options.every(validAnswer);
const validSetup = (doc: unknown) => shape(doc, ["enabled", "mode", "default_channel_ids", "prompts", "intercord_revision"]) &&
    flags(doc, "enabled") && doc.mode === 0 && numbers(doc.default_channel_ids) && validRevision(doc.intercord_revision) &&
    Array.isArray(doc.prompts) && doc.prompts.length <= MAX_QUESTIONS && doc.prompts.every(validQuestion);
const validWishes = (doc: unknown) =>
    shape(doc, ["onboarding_responses", "added_channel_ids", "removed_channel_ids", "show_all_channels", "revision", "onboarding_revision"]) &&
    numbers(doc.onboarding_responses, MAX_QUESTIONS * MAX_ANSWERS) && numbers(doc.added_channel_ids) && numbers(doc.removed_channel_ids) &&
    flags(doc, "show_all_channels") && validRevision(doc.revision) && validRevision(doc.onboarding_revision);

// The guild in the path is this community's own. The core adds the origin, and a
// host knows no other guild.
const guild = (method: RequestRule["method"], name: string, body: (body: unknown) => boolean): RequestRule => {
    const whole = new RegExp(`^/api/v10/guilds/[1-9][0-9]{0,19}/${name}$`);
    return { method, allows: (_community, path, value) => whole.test(path) && !path.endsWith("\n") && body(value) };
};

export const onboardingRequests = requestTable(
    guild("GET", "onboarding", noBody),
    guild("PUT", "onboarding", validSetup),
    guild("GET", "onboarding-responses", noBody),
    guild("PUT", "onboarding-responses", validWishes)
);

const emojiOf = ({ id, name }: AnswerEmoji) => id === undefined ? { emoji_name: name } : { emoji_id: id };
const answerOf = ({ id, title, description, emoji, channels }: Answer) => ({
    ...id !== undefined && { id }, title, ...description && { description }, channel_ids: channels, ...emoji && emojiOf(emoji)
});
const questionOf = ({ id, title, menu, single, required, joining, answers }: Question) => ({
    ...id !== undefined && { id }, type: Number(menu), title, single_select: single, required, in_onboarding: joining, options: answers.map(answerOf)
});
const setupOf = ({ enabled, defaults, questions }: Setup) => ({ enabled, mode: 0, default_channel_ids: defaults, prompts: questions.map(questionOf) });
const wishesOf = ({ answers, added, removed, all }: Wishes) =>
    ({ onboarding_responses: answers, added_channel_ids: added, removed_channel_ids: removed, show_all_channels: all });

// The view is not trusted with the form of what it sends.
function change(action: unknown): FeatureRequest | undefined {
    if (!record(action) || !number(action.guildId)) return;
    const path = "/api/v10/guilds/" + action.guildId;
    try {
        const { setup, wishes, revision, of } = action as unknown as { setup: Setup; wishes: Wishes; revision: number; of: number; };
        const body = action.action === "save" ? { ...setupOf(setup), intercord_revision: revision }
            : action.action === "answer" ? { ...wishesOf(wishes), revision, onboarding_revision: of } : undefined;
        const request: FeatureRequest | undefined = body && { method: "PUT", body, ...action.action === "save"
            ? { path: path + "/onboarding", limit: QUESTIONS_LIMIT } : { path: path + "/onboarding-responses", limit: ANSWERS_LIMIT } };
        return request && onboardingRequests.some(rule => rule.method === "PUT" && rule.allows("", request.path, request.body)) ? request : undefined;
    } catch {
        return;
    }
}

export function createOnboarding({ stop, currentMember, send }: FeatureSession) {
    return async function onboarding(memberId: string, action: OnboardingAction): Promise<OnboardingResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        const reading = record(action) && action.action === "read" && number(action.guildId);
        const request = reading ? undefined : change(action);
        if (!reading && !request) return { state: "invalid" };
        const { guildId } = action, path = "/api/v10/guilds/" + guildId + "/onboarding";
        try {
            const responses = request ? [send(request)] : [
                send({ method: "GET", path, limit: QUESTIONS_LIMIT }), send({ method: "GET", path: path + "-responses", limit: ANSWERS_LIMIT })
            ];
            if (responses.some(response => !response)) {
                stop("expired");
                return { state: "unauthorized" };
            }
            const [first, second] = await Promise.all(responses);
            if (reading) return { state: "read", onboarding: parseOnboarding(first, guildId), own: parseOwn(second, guildId, memberId) };
            return action.action === "save" ? { state: "saved", onboarding: parseOnboarding(first, guildId) }
                : { state: "answered", own: parseOwn(first, guildId, memberId) };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NotFoundResponse) return { state: "gone" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof RequirementsResponse) return { state: "below" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof InvalidResponse || error instanceof BadRequestResponse || error instanceof TooLargeResponse) return { state: "invalid" };
            return { state: "unclear" };
        }
    };
}

// The number that Discord's routes of a host have for a channel. Every host makes
// it in this way from the channel's ID, which docs/onboarding.md promises. The
// directory of members has only the ID.
export const numberOf = (origin: string, community: string, kind: string, id: string) => {
    const digest = createHash("sha256").update(JSON.stringify(["intercord-id-v1", origin, community, kind, id])).digest();
    return String((digest.readBigUInt64BE() >> 4n) + 1n);
};
export const channelNumber = (origin: string, community: string, id: string) => numberOf(origin, community, "channel", id);

// Only for hosts whose questions name channels by it. The guild's number is made
// in the same way. If the host has another one, its channels have others too, and
// the list would be empty. Then it has no onboarding here and shows every channel.
export function withNumbers<T extends { origin: string; id: string; onboarding?: { guildId: string; }; channels: { id: string; number?: string; }[]; }>(community: T): T {
    if (community.onboarding && community.onboarding.guildId !== numberOf(community.origin, community.id, "community", community.id)) return { ...community, onboarding: undefined };
    return community.onboarding ? {
        ...community, channels: community.channels.map(channel => ({ ...channel, number: channelNumber(community.origin, community.id, channel.id) }))
    } : community;
}
