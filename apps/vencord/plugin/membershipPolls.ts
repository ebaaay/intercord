// Polls below a channel's messages. The host decides and counts. The question is
// also the text of the message, so a client without polls shows that.
import { memberMessageSequence, timestamp } from "./chat";
import { type MemberRequest, validRequestId } from "./membershipFeature";
import { validEmoji } from "./membershipReactions";
import { visible } from "./protocol";
import { record } from "./validation";

export interface PollAnswer { id: number; text: string; emoji?: string; count: number; me: boolean; }
export interface Poll { question: string; answers: PollAnswer[]; multiple: boolean; endsAt: string; ended: boolean; voters: number; }

export interface NewPoll { question: string; answers: { text: string; emoji?: string; }[]; multiple: boolean; hours: number; }

export const MAX_QUESTION = 300, MAX_ANSWER = 55, MAX_ANSWERS = 10;
// Discord's choices, in hours.
export const DURATIONS = [1, 4, 8, 24, 3 * 24, 7 * 24, 14 * 24];
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

// The host's vote was refused because the poll has ended.
export class PollClosed extends Error {}
// An earlier version of this new poll arrived after all.
export class PollPosted extends Error {}

// Only what every host refuses. The rule for new text is stricter, see newPoll.
const shown = (value: unknown, max: number): value is string => typeof value === "string" && !!value &&
    Array.from(value).length <= max && !/[\p{Cc}\p{Cs}]/u.test(value);
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function parsePoll(value: unknown): Poll {
    if (!record(value) || Object.keys(value).length !== 6 || !shown(value.question, MAX_QUESTION) || typeof value.multiple !== "boolean" ||
        typeof value.ended !== "boolean" || !whole(value.voters) || !Array.isArray(value.answers) ||
        !value.answers.length || value.answers.length > MAX_ANSWERS) throw new Error("Invalid poll");
    const { question, multiple, ended, voters } = value;
    const answers = value.answers.map((item, index): PollAnswer => {
        if (!record(item) || Object.keys(item).length !== ("emoji" in item ? 5 : 4) || item.id !== index + 1 || !shown(item.text, MAX_ANSWER) ||
            "emoji" in item && !validEmoji(item.emoji) || !whole(item.count) || item.count > voters ||
            typeof item.me !== "boolean" || item.me && !item.count) throw new Error("Invalid poll answer");
        return { id: item.id, text: item.text, ..."emoji" in item && { emoji: item.emoji as string }, count: item.count, me: item.me };
    });
    const votes = countVotes(answers);
    if (votes < voters || !multiple && (votes !== voters || answers.filter(({ me }) => me).length > 1)) throw new Error("Invalid poll votes");
    return { question, answers, multiple, endsAt: timestamp(value.endsAt), ended, voters };
}

export function parsePollChange(doc: unknown): Poll {
    if (!record(doc) || Object.keys(doc).length !== 2 || typeof doc.changed !== "boolean") throw new Error("Invalid poll change");
    return parsePoll(doc.poll);
}

// One line without spaces around it, as the host wants it. It refuses direction marks,
// which some keyboards add. Empty if nothing in it can be seen.
export function pollText(text: string) {
    const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/[\p{Cs}\p{Bidi_Control}]/gu, "").trim();
    return visible(line) ? line : "";
}

export function newPoll(value: unknown): NewPoll {
    if (!record(value) || Object.keys(value).length !== 4 || typeof value.multiple !== "boolean" || !Array.isArray(value.answers) ||
        !value.answers.length || value.answers.length > MAX_ANSWERS || !whole(value.hours) || value.hours < 1 || value.hours > 768) throw new Error("Invalid new poll");
    const text = (item: unknown, max: number) => {
        if (!shown(item, max) || pollText(item) !== item) throw new Error("Invalid poll text");
        return item;
    };
    return {
        question: text(value.question, MAX_QUESTION), multiple: value.multiple, hours: value.hours,
        answers: value.answers.map(item => {
            if (!record(item) || Object.keys(item).length !== ("emoji" in item ? 2 : 1) || "emoji" in item && !validEmoji(item.emoji)) throw new Error("Invalid poll answer");
            return { text: text(item.text, MAX_ANSWER), ..."emoji" in item && { emoji: item.emoji as string } };
        })
    };
}

// Whether the host has this poll. It has its own spelling of an emoji, so only
// whether there is one counts.
export function samePoll({ question, answers, multiple }: Poll, asked: NewPoll) {
    return question === asked.question && multiple === asked.multiple && answers.length === asked.answers.length &&
        answers.every(({ text, emoji }, i) => text === asked.answers[i].text && !!emoji === !!asked.answers[i].emoji);
}

// The whole choice of a member. None at all takes the vote back.
export function pollChoice(value: unknown): number[] {
    if (!Array.isArray(value) || value.length > MAX_ANSWERS || new Set(value).size !== value.length ||
        value.some(id => !Number.isInteger(id) || id < 1 || id > MAX_ANSWERS)) throw new Error("Invalid poll choice");
    return value.toSorted((a, b) => a - b);
}

export const ownChoice = ({ answers }: Poll) => answers.filter(({ me }) => me).map(({ id }) => id);
export const countVotes = (answers: PollAnswer[]) => answers.reduce((sum, { count }) => sum + count, 0);

export function allowedPollRequest(id: string, method: MemberRequest["method"], path: string, body: unknown) {
    const prefix = "/v1/communities/" + id + "/channels/";
    const match = path.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}\/polls(?:\/([^/]+)\/(vote|end))?$/.exec(path.slice(prefix.length));
    if (!match) return false;
    const [, message, action] = match;
    try {
        if (!action) {
            if (method !== "POST" || !record(body) || !validRequestId(body.nonce)) return false;
            const poll = { ...body };
            delete poll.nonce;
            newPoll(poll);
            return true;
        }
        memberMessageSequence(message);
        if (action === "end") return method === "POST" && body === undefined;
        if (method !== "PUT" || !record(body) || Object.keys(body).length !== 1) return false;
        pollChoice(body.answers);
        return true;
    } catch {
        return false;
    }
}

// As Discord counts: a share of all votes, so that several answers add up to
// 100. Every answer with the most votes wins.
export function pollResults({ answers }: Poll, ended: boolean) {
    const votes = countVotes(answers);
    const most = Math.max(...answers.map(({ count }) => count));
    return answers.map(answer => ({
        ...answer, percent: votes ? Math.round(100 * answer.count / votes) : 0, winner: ended && answer.count > 0 && answer.count === most
    }));
}

export type TimeLeft = { days: number; } | { hours: number; } | { minutes: number; };

// With Discord's units: the larger one only from two on. Nothing once the time is over.
export function timeLeft(endsAt: string, now = Date.now()): TimeLeft | undefined {
    const left = Date.parse(endsAt) - now;
    if (left <= 0) return;
    if (left >= 2 * DAY) return { days: Math.floor(left / DAY) };
    if (left >= 2 * HOUR) return { hours: Math.floor(left / HOUR) };
    return { minutes: Math.floor(left / MINUTE) };
}

// Milliseconds until that changes, just past it. Never longer than a timer can wait.
export function untilTimeChanges(endsAt: string, now = Date.now()) {
    const left = Math.max(Date.parse(endsAt) - now, 0);
    return left % (left >= 2 * HOUR ? HOUR : MINUTE) + 5;
}
