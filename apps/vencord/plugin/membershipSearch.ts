import { parseMemberMessage, UnauthorizedResponse, validMessageContent } from "./chat";
import { type FeatureSession, requestTable, route, validMember, validRequestId, validRevision } from "./membershipFeature";
import { messageNumber } from "./membershipReadState";
import { RateLimitedResponse } from "./rateLimit";
import { record } from "./validation";

type Place = { at: number; channel: string; message: string; };
export type SearchQuery = { content?: string; author?: string; channel?: string; before?: Place;
    // Only on hosts with stickers in messages.
    with?: ["stickers"]; };
type Hit = ReturnType<typeof parseMemberMessage> & { channel: string; };
export type SearchResult = { messages: Hit[]; next: Place | null; } | { error: "words"; } | { wait: number; };

export class SearchWordsResponse extends Error {}

function place(value: unknown): value is Place {
    return record(value) && Object.keys(value).length === 3 && validRevision(value.at) &&
        validRequestId(value.channel) && messageNumber(value.message) !== undefined;
}

function query(value: unknown): value is SearchQuery {
    return record(value) && (Object.hasOwn(value, "content") || Object.hasOwn(value, "author")) &&
        Object.entries(value).every(([key, field]) => {
            switch (key) {
                case "content": return validMessageContent(field, 1024);
                case "author": return validMember(field);
                case "channel": return validRequestId(field);
                case "before": return place(field);
                case "with": return Array.isArray(field) && field.length === 1 && field[0] === "stickers";
                default: return false;
            }
        });
}

export const searchRequests = requestTable(route("POST", "/search", query));

function after(left: Place, right: Place) {
    return left.at < right.at || left.at === right.at && (messageNumber(left.message)! < messageNumber(right.message)! ||
        left.message === right.message && left.channel > right.channel);
}

export function searchPage(value: unknown, asked: SearchQuery): SearchResult {
    const bad = () => new Error("Invalid search results");
    if (!record(value) || Object.keys(value).length !== 4 || !validRevision(value.total) || value.total > 2000 ||
        typeof value.atLeast !== "boolean" || !Array.isArray(value.messages) || value.messages.length !== Math.min(25, value.total)) throw bad();
    let previous = asked.before;
    const seen = new Set<string>();
    const messages = value.messages.map(item => {
        if (!record(item) || !validRequestId(item.channel) || asked.channel && asked.channel !== item.channel) throw bad();
        const { channel, ...fields } = item;
        const message = parseMemberMessage(fields, !!asked.with);
        const current = { at: Date.parse(message.createdAt), channel, message: message.id };
        const key = channel + ":" + message.id;
        if (!place(current) || asked.author && asked.author !== message.authorId || seen.has(key) ||
            previous && !after(current, previous)) throw bad();
        seen.add(key);
        previous = current;
        return { ...message, channel };
    });
    const { next } = value;
    if (value.atLeast || value.total > 25) {
        if (!place(next) || asked.channel && asked.channel !== next.channel || asked.before && !after(next, asked.before) ||
            (value.total > 25 ? !previous || after(next, previous) || after(previous, next) : previous && after(previous, next))) throw bad();
    } else if (next !== null) throw bad();
    return { messages, next };
}

export function createSearch({ base, currentMember, send, stop }: FeatureSession) {
    return {
        async search(member: string, fields: SearchQuery): Promise<SearchResult> {
            if (!query(fields) || !currentMember(member)) throw new Error("Search unavailable");
            try {
                const answer = await send({ path: base + "/search", method: "POST", body: fields, limit: 256 * 1024 });
                if (!currentMember(member)) throw new Error("Search unavailable");
                return searchPage(answer, fields);
            } catch (error) {
                if (error instanceof UnauthorizedResponse) stop("disconnected");
                if (error instanceof SearchWordsResponse) return { error: "words" };
                if (error instanceof RateLimitedResponse) return { wait: Math.ceil(error.limited.retryAfterMs / 1000) };
                throw error;
            }
        }
    };
}
