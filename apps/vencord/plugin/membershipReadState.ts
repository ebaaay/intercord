import { ForbiddenResponse, FullResponse, InvalidResponse, UnauthorizedResponse, UnavailableResponse } from "./chat";
import { type FeatureSession, fields, noBody, requestTable, route, validRevision } from "./membershipFeature";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { record } from "./validation";

// Only this member can read or change these. docs/read-state.md has the rules.
export type HostReads = { revision: number; positions: { channel: string; message: string | null; }[]; };
export type ReadMark = { channel: string; message: string; unread: boolean; };
export type ReadLoad = HostReads | { retryAfterMs: number; };
export type ReadSave = ReadLoad | "refused";

export const MAX_MARKS = 200;
export const READ_FLUSH_MS = 5000;

export const readStateRequests = requestTable(
    route("GET", "/read-state", noBody),
    route("POST", "/read-state", fields("revision", "marks"))
);

// The number of a member-mode message. IDs can exceed JavaScript's safe integers.
export function messageNumber(id: unknown) {
    const number = typeof id === "string" && /^msg-[1-9][0-9]{0,18}$/.test(id) ? BigInt(id.slice(4)) : undefined;
    return number !== undefined && number <= 9_223_372_036_854_775_807n ? number : undefined;
}

function validChannel(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function parseReads(doc: unknown): HostReads {
    if (!record(doc) || Object.keys(doc).length !== 2 || !validRevision(doc.revision) ||
        !Array.isArray(doc.positions) || doc.positions.length > MAX_MARKS) throw new Error("Invalid read state");
    const seen = new Set<string>();
    const positions = doc.positions.map(entry => {
        if (!record(entry) || Object.keys(entry).length !== 2 || !validChannel(entry.channel) || seen.has(entry.channel) ||
            entry.message !== null && messageNumber(entry.message) === undefined) throw new Error("Invalid read state");
        seen.add(entry.channel);
        return { channel: entry.channel, message: entry.message as string | null };
    });
    return { revision: doc.revision, positions };
}

function validMarks(marks: unknown): marks is ReadMark[] {
    return Array.isArray(marks) && marks.length >= 1 && marks.length <= MAX_MARKS &&
        new Set(marks.map(mark => mark?.channel)).size === marks.length &&
        marks.every(mark => record(mark) && Object.keys(mark).length === 3 && validChannel(mark.channel) &&
            messageNumber(mark.message) !== undefined && typeof mark.unread === "boolean");
}

export function createReadState({ base, status, stop, currentMember, send }: FeatureSession) {
    async function request(memberId: string, body?: { revision: number; marks: ReadMark[]; }, signal?: AbortSignal): Promise<ReadLoad> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({
            path: base + "/read-state", method: body ? "POST" : "GET", body, limit: 64 * 1024, signal
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            signal?.throwIfAborted();
            if (status().state !== "active") throw new Error("No member session");
            return parseReads(result);
        } catch (error) {
            if (error instanceof UnauthorizedResponse && status().state === "active") stop("disconnected");
            if (error instanceof RateLimitedResponse) return { retryAfterMs: error.limited.retryAfterMs };
            if (error instanceof FullResponse || error instanceof UntimedLimitResponse ||
                error instanceof UnavailableResponse && error.message === "Unexpected HTTP status 503") return { retryAfterMs: 0 };
            throw error;
        }
    }

    return {
        readState: (memberId: string) => request(memberId),
        // "refused" means that sending the same marks again cannot work.
        async markRead(memberId: string, revision: number, marks: ReadMark[], signal?: AbortSignal): Promise<ReadSave> {
            if (!validRevision(revision) || !validMarks(marks)) return "refused";
            try {
                return await request(memberId, {
                    revision, marks: marks.map(({ channel, message, unread }) => ({ channel, message, unread }))
                }, signal);
            } catch (error) {
                if (error instanceof InvalidResponse || error instanceof ForbiddenResponse) return "refused";
                throw error;
            }
        }
    };
}
