import { identifier, label, record } from "./validation";
import { parseForumConfig, type ForumConfig } from "./forum";

export type ChannelKind = "category" | "text" | "announcement" | "forum" | "voice";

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
    forum?: ForumConfig;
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
    forum?: ForumConfig;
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

function text(value: unknown, max: number, nullable: false): string;
function text(value: unknown, max: number, nullable: true): string | null;
function text(value: unknown, max: number, nullable: boolean): string | null {
    if (nullable && value === null) return null;
    if (typeof value !== "string") throw new Error("Invalid channel text");
    if (nullable && !value.trim()) return null;
    label(value, max);
    return value;
}

function parseRaw(value: unknown): RawChannel {
    if (!record(value) || (value.type !== "category" && value.type !== "text" &&
        value.type !== "announcement" && value.type !== "forum" && value.type !== "voice")) {
        throw new Error("Invalid owner channel");
    }
    const id = identifier(value.id);
    const name = text(value.name, 100, false);
    const topic = text(value.topic, 1024, true);
    const parentId = value.parentId === null ? null : identifier(value.parentId);
    const permissionsMode = value.permissionsMode === "category" ? "category" : value.permissionsMode === "custom" ? "custom" : undefined;
    if (!permissionsMode || !Array.isArray(value.overwrites)) throw new Error("Invalid owner channel permissions");
    if (value.type === "category" && (parentId !== null || topic !== null || value.slowmode !== 0 || permissionsMode !== "custom")) {
        throw new Error("Invalid owner category");
    }
    if (value.type === "voice" && value.slowmode !== 0) throw new Error("Invalid voice channel");
    if (permissionsMode === "category" && (parentId === null || value.overwrites.length !== 0)) {
        throw new Error("Invalid synchronized channel");
    }
    const forum = "forum" in value ? parseForumConfig(value.forum) : undefined;
    if (value.type === "forum" ? !forum : forum !== undefined) throw new Error("Invalid owner forum metadata");
    return {
        id, name, type: value.type, parentId, position: integer(value.position, 199), topic,
        slowmode: integer(value.slowmode, 21_600), permissionsMode, overwrites: value.overwrites,
        ...forum && { forum }
    };
}

export function parseOwnerChannels(doc: unknown): { raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } {
    if (!record(doc) || typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision < 0 ||
        !Array.isArray(doc.channels) || doc.channels.length < 1 || doc.channels.length > 200) throw new Error("Invalid owner channel catalog");
    const raw = doc.channels.map(parseRaw);
    if (new Set(raw.map(channel => channel.id)).size !== raw.length || new Set(raw.map(channel => channel.position)).size !== raw.length ||
        raw.some(channel => channel.position >= raw.length) || !raw.every((channel, index) => raw.some(other => other.position === index))) {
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
        edits.some((channel, index) => channel.id !== raw[index]?.id) ||
        edits.some(channel => !existing.has(channel.id))) {
        throw new Error("Invalid channel edit set");
    }
    if (raw.some(channel => !edits.some(edit => edit.id === channel.id))) throw new Error("Invalid channel edit set");
    const categories = new Set(edits.filter(channel => channel.type === "category").map(channel => channel.id));
    const next = edits.map(edit => {
        const old = existing.get(edit.id);
        const types: ChannelKind[] = ["category", "text", "announcement", "forum", "voice"];
        if (!old || !types.includes(edit.type) || edit.type !== old.type) {
            throw new Error("Invalid channel edit");
        }
        const parentId = edit.parentId === null ? null : identifier(edit.parentId);
        const name = text(edit.name, 100, false);
        if (edit.type === "category" && (parentId !== null || edit.topic !== null || edit.slowmode !== 0)) throw new Error("Invalid category edit");
        if (edit.type === "voice" && edit.slowmode !== 0) throw new Error("Invalid voice edit");
        if (edit.type !== "category" && parentId !== null && !categories.has(parentId)) throw new Error("Invalid channel parent");
        if (edit.id === "general" && edit.type !== "text") throw new Error("The general channel must remain text");
        const permissionsMode = old.permissionsMode;
        return {
            id: identifier(edit.id), name, type: edit.type, parentId: edit.type === "category" ? null : parentId,
            position: old.position, topic: edit.type === "category" ? null : text(edit.topic, 1024, true),
            slowmode: integer(edit.slowmode, 21_600), permissionsMode,
            ...old.forum && { forum: old.forum }
        };
    });
    return next;
}
