import { identifier, record } from "./validation";

export type ChannelKind = "category" | "text" | "announcement";

export interface RawChannel {
    id: string;
    name: string;
    type: ChannelKind;
    parentId: string | null;
    position: number;
    topic: string | null;
    slowmode: number;
    permissionsMode: "custom" | "category";
    overwrites: unknown[];
}

export interface OwnerChannel {
    id: string;
    name: string;
    type: ChannelKind;
    parentId: string | null;
    position: number;
    topic: string | null;
    slowmode: number;
    permissionsMode: "custom" | "category";
}

export interface OwnerChannelSnapshot {
    revision: number;
    channels: OwnerChannel[];
}

export interface EditableChannel {
    id: string;
    name: string;
    type: ChannelKind;
    parentId: string | null;
    topic: string | null;
    slowmode: number;
}

function integer(value: unknown, max: number) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error("Invalid channel number");
    return value;
}

function nullableText(value: unknown, max: number) {
    if (value === null) return null;
    if (typeof value !== "string") throw new Error("Invalid channel text");
    const text = value.trim();
    if (!text) return null;
    // These controls are forbidden in names and topics because they alter display or parsing.
    // eslint-disable-next-line no-control-regex
    if (Array.from(text).length > max || /[\u0000-\u001f\u007f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(text)) {
        throw new Error("Invalid channel text");
    }
    return text;
}

function parseRaw(value: unknown): RawChannel {
    if (!record(value) || (value.type !== "category" && value.type !== "text" && value.type !== "announcement")) {
        throw new Error("Invalid owner channel");
    }
    const id = identifier(value.id);
    const name = nullableText(value.name, 100);
    if (!name) throw new Error("Invalid owner channel name");
    const topic = value.type === "category" ? null : nullableText(value.topic, 1024);
    const parentId = value.parentId === null ? null : identifier(value.parentId);
    const permissionsMode = value.permissionsMode === "category" ? "category" : value.permissionsMode === "custom" ? "custom" : undefined;
    if (!permissionsMode || !Array.isArray(value.overwrites)) throw new Error("Invalid owner channel permissions");
    if (value.type === "category" && (parentId !== null || topic !== null || value.slowmode !== 0 || permissionsMode !== "custom")) {
        throw new Error("Invalid owner category");
    }
    return {
        id, name, type: value.type, parentId, position: integer(value.position, 199), topic,
        slowmode: integer(value.slowmode, 21_600), permissionsMode, overwrites: value.overwrites
    };
}

export function parseOwnerChannels(doc: unknown): { raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } {
    if (!record(doc) || typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision < 0 ||
        !Array.isArray(doc.channels) || doc.channels.length < 1 || doc.channels.length > 200) throw new Error("Invalid owner channel catalog");
    const raw = doc.channels.map(parseRaw);
    if (new Set(raw.map(channel => channel.id)).size !== raw.length || new Set(raw.map(channel => channel.position)).size !== raw.length) {
        throw new Error("Invalid owner channel ordering");
    }
    const categories = new Set(raw.filter(channel => channel.type === "category").map(channel => channel.id));
    if (!raw.some(channel => channel.id === "general" && channel.type === "text") ||
        raw.some(channel => channel.type !== "category" && channel.parentId !== null && !categories.has(channel.parentId))) {
        throw new Error("Invalid owner channel parents");
    }
    const channels = raw.map(({ overwrites: _overwrites, ...channel }) => channel);
    return { raw, snapshot: { revision: doc.revision, channels } };
}

export function serializeChannels(raw: RawChannel[], edits: EditableChannel[]) {
    const existing = new Map(raw.map(channel => [channel.id, channel]));
    if (edits.length !== raw.length || edits.length < 1 || edits.length > 200 ||
        new Set(edits.map(channel => channel.id)).size !== edits.length ||
        edits.some(channel => !existing.has(channel.id))) {
        throw new Error("Invalid channel edit set");
    }
    if (raw.some(channel => !edits.some(edit => edit.id === channel.id))) throw new Error("Invalid channel edit set");
    const categories = new Set(edits.filter(channel => channel.type === "category").map(channel => channel.id));
    const next = edits.map((edit, position) => {
        const old = existing.get(edit.id);
        if (!old || (edit.type !== "category" && edit.type !== "text" && edit.type !== "announcement") || edit.type !== old.type) {
            throw new Error("Invalid channel edit");
        }
        const parentId = edit.parentId === null ? null : identifier(edit.parentId);
        const name = nullableText(edit.name, 100);
        if (!name) throw new Error("Invalid channel name");
        if (edit.type === "category" && (parentId !== null || edit.topic !== null || edit.slowmode !== 0)) throw new Error("Invalid category edit");
        if (edit.type !== "category" && parentId !== null && !categories.has(parentId)) throw new Error("Invalid channel parent");
        if (edit.id === "general" && edit.type !== "text") throw new Error("The general channel must remain text");
        const permissionsMode = old.permissionsMode;
        const overwrites = old.overwrites;
        return {
            id: identifier(edit.id), name, type: edit.type, parentId: edit.type === "category" ? null : parentId,
            position, topic: edit.type === "category" ? null : nullableText(edit.topic, 1024),
            slowmode: integer(edit.slowmode, 21_600), permissionsMode, overwrites
        };
    });
    return next;
}
