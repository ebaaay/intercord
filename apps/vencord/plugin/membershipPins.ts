import { memberMessageSequence, parseMemberMessage, timestamp } from "./chat";
import { validMember, type MemberRequest } from "./membershipFeature";
import { record } from "./validation";

export function pinTime(value: unknown) {
    if (typeof value !== "string" || !/\.\d{3}Z$/.test(value) || value < "1970-01-01T00:00:00.000Z") {
        throw new Error("Invalid pin timestamp");
    }
    return timestamp(value);
}

export function allowedPinRequest(id: string, method: MemberRequest["method"], path: string, body: unknown) {
    const prefix = "/v1/communities/" + id + "/channels/";
    if (body !== undefined || !path.startsWith(prefix)) return false;
    const match = /^[A-Za-z0-9_-]{1,128}\/pins(.*)$/s.exec(path.slice(prefix.length));
    if (!match) return false;
    const tail = match[1];
    try {
        if (method === "GET") {
            if (!tail || tail === "?with=stickers") return true;
            const start = tail.startsWith("?with=stickers&before=") ? "?with=stickers&before=" : "?before=";
            return tail.startsWith(start) && tail === start + encodeURIComponent(pinTime(decodeURIComponent(tail.slice(start.length))));
        }
        if ((method !== "PUT" && method !== "DELETE") || !tail.startsWith("/")) return false;
        memberMessageSequence(tail.slice(1));
        return true;
    } catch {
        return false;
    }
}

export function parsePins(doc: unknown, before?: string, stickers = false) {
    if (!record(doc) || Object.keys(doc).length !== 2 || typeof doc.more !== "boolean" ||
        !Array.isArray(doc.pins) || doc.pins.length > 50 || doc.more && !doc.pins.length) {
        throw new Error("Invalid pins page");
    }
    let previous = before;
    const ids = new Set<string>();
    const pins = doc.pins.map(row => {
        if (!record(row) || Object.keys(row).length !== 3 || !validMember(row.by)) throw new Error("Invalid pin");
        const pinnedAt = pinTime(row.pinnedAt);
        const message = parseMemberMessage(row.message, stickers);
        if (previous !== undefined && pinnedAt >= previous || ids.has(message.id)) throw new Error("Invalid pin order");
        previous = pinnedAt;
        ids.add(message.id);
        return { pinnedAt, message };
    });
    return { pins, next: doc.more ? previous : undefined };
}

export type PinsPage = ReturnType<typeof parsePins>;
