// Custom emoji, stickers, role icons and the banner, in the main process and in the view. The host's
// rules are in docs/expressions.md. An ID or a hash only names a picture.
import type { IconImage } from "./communityIconCache";
import { iconHash, showable } from "./protocol";
import { label, record, snowflake } from "./validation";

// A name is Discord's: letters, digits and underscores.
export const validEmojiName = (value: unknown): value is string => typeof value === "string" && /^\w{2,32}$/.test(value);
// As many still ones as the host takes.
export const MAX_EMOJI = 50;
export const MAX_STICKERS = 5;
// Uploads and stored pictures of emoji and role icons.
export const MAX_PICTURE_BYTES = 256 * 1024;
// Those of stickers and the banner.
export const MAX_LARGE_BYTES = 512 * 1024;
export const MAX_PICTURE_SIDE = 512;
export const MAX_STICKER_SIDE = 320;

export interface CustomEmoji {
    id: string;
    name: string;
    animated: boolean;
    // Who added it, only for members who may add or change emoji.
    user?: { id: string; name: string; };
}

// What people write about a sticker. `tags` is the related emoji.
export interface StickerWords { name: string; tags: string; description: string | null; }
export interface Sticker extends StickerWords {
    id: string;
    user?: { id: string; name: string; };
}
// As a message has it. The name is the one from when it was sent.
export interface SentSticker { id: string; name: string; }

export interface Expressions {
    guildId: string;
    // `change` says whether the host can take new pictures now.
    emoji?: { change: boolean; };
    roleIcons?: { change: boolean; };
    stickers?: { change: boolean; };
    banner?: { change: boolean; };
}

export type ExpressionAction = { guildId: string; } & (
    | { action: "list"; }
    // `data` is a PNG.
    | { action: "add"; name: string; data: string; }
    | { action: "rename"; id: string; name: string; }
    | { action: "delete"; id: string; }
    // A PNG, a Unicode emoji, or null for neither.
    | { action: "roleIcon"; role: string; icon: { data: string; } | { emoji: string; } | null; }
    | { action: "stickers"; }
    | { action: "addSticker"; words: StickerWords; data: string; }
    | { action: "editSticker"; id: string; words: StickerWords; }
    | { action: "deleteSticker"; id: string; }
    // Null removes it.
    | { action: "banner"; picture: BannerPicture | null; }
);
export interface BannerPicture { type: "image/png" | "image/jpeg"; data: string; }

export type ExpressionResult =
    | { state: "list"; emojis: CustomEmoji[]; }
    | { state: "stickers"; stickers: Sticker[]; }
    | { state: "saved"; emoji?: CustomEmoji; sticker?: Sticker; banner?: string | null; }
    | { state: "limited"; seconds: number; }
    // After "unclear" the change may have been made. Nothing of it can be repeated safely.
    | { state: "denied" | "gone" | "full" | "invalid" | "large" | "busy" | "unauthorized"; }
    // `unread`: the list could not be read again either.
    | { state: "unclear"; unread?: boolean; };

// The last is the picture in the card of a link.
export type PictureName = { emoji: string; } | { sticker: string; } | { banner: string; } | { role: string; hash: string; } |
    { channel: string; message: string; hash: string; };
// "missing": the host answered and has no such picture any more. Without an answer there is nothing.
export type PictureAnswer = IconImage | "missing" | { waitMs: number; } | undefined;
export const pictureKey = (name: PictureName) => "emoji" in name ? "emoji:" + name.emoji : "sticker" in name ? "sticker:" + name.sticker
    : "banner" in name ? "banner:" + name.banner : ("role" in name ? name.role : name.channel + "/" + name.message) + ":" + name.hash;
export const pictureLimit = (name: PictureName) => "sticker" in name || "banner" in name ? MAX_LARGE_BYTES : MAX_PICTURE_BYTES;

// The picture's name below the community, or nothing for what no host names.
export function picturePath(name: unknown) {
    if (!record(name)) return;
    if (Object.keys(name).length === 1) {
        const number = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value);
        if (number(name.emoji)) return "/emojis/" + name.emoji;
        if (number(name.sticker)) return "/stickers/" + name.sticker;
        if (iconHash(name.banner)) return "/banner/" + name.banner;
    }
    if (Object.keys(name).length === 2 && typeof name.role === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(name.role) && iconHash(name.hash)) {
        return `/role-icons/${name.role}/${name.hash}`;
    }
    if (Object.keys(name).length === 3 && typeof name.channel === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(name.channel) &&
        typeof name.message === "string" && /^msg-[1-9][0-9]{0,18}$/.test(name.message) && iconHash(name.hash)) {
        return `/card-pictures/${name.channel}/${name.message}/${name.hash}`;
    }
}

function addedBy({ user }: Record<string, unknown>) {
    if (user !== undefined && !record(user)) throw new Error("Invalid member");
    return user && { user: { id: snowflake(user.id), name: label(user.global_name ?? user.username) } };
}

export function parseEmoji(value: unknown): CustomEmoji {
    if (!record(value) || !validEmojiName(value.name) || typeof value.animated !== "boolean") throw new Error("Invalid emoji");
    return { id: snowflake(value.id), name: value.name, animated: value.animated, ...addedBy(value) };
}

// Spaces as the host counts them. `trim` also takes U+FEFF away, and a name that only
// this client refuses would hide every message beside it.
const spaced = /^\p{White_Space}|\p{White_Space}$/u;
const line = (value: unknown, least: number, most: number): value is string =>
    showable(value, most) && !spaced.test(value) && Array.from(value).length >= least;
export const validStickerName = (value: unknown): value is string => line(value, 2, 30);
export const validStickerTags = (value: unknown): value is string => line(value, 1, 200);
export const validStickerDescription = (value: unknown): value is string | null => value === null || line(value, 2, 100);
export const validWords = (value: unknown): value is StickerWords => record(value) && Object.keys(value).length === 3 &&
    validStickerName(value.name) && validStickerTags(value.tags) && validStickerDescription(value.description);

// Every sticker of a host is a still picture of its community.
export function parseSticker(value: unknown): Sticker {
    if (!record(value) || value.type !== 2 || value.format_type !== 1 || value.available !== true) throw new Error("Invalid sticker");
    const { name, tags, description } = value, words = { name, tags, description };
    if (!validWords(words)) throw new Error("Invalid sticker");
    return { id: snowflake(value.id), ...words, ...addedBy(value) };
}

export function parseStickers(value: unknown): Sticker[] {
    // A later host may have room for more, up to Discord's highest number.
    if (!Array.isArray(value) || value.length > 60) throw new Error("Invalid sticker list");
    const stickers = value.map(parseSticker);
    if (new Set(stickers.map(({ id }) => id)).size !== stickers.length) throw new Error("Duplicate sticker");
    return stickers;
}

// At most this many in one message.
export const MAX_SENT = 3;
export function parseStickerIds(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > MAX_SENT || new Set(value).size !== value.length) throw new Error("Invalid stickers");
    return value.map(snowflake);
}

export function parseSent(value: unknown): SentSticker[] {
    const sent = Array.isArray(value) ? value.map(item => {
        if (!record(item) || Object.keys(item).length !== 2 || !validStickerName(item.name)) throw new Error("Invalid stickers");
        return { id: snowflake(item.id), name: item.name };
    }) : [];
    parseStickerIds(sent.map(({ id }) => id));
    return sent;
}
// What others get as the text of a message with nothing but stickers.
export const stickerNames = (stickers: SentSticker[]) => stickers.map(({ name }) => `:${name}:`).join(" ");

export function parseEmojis(value: unknown): CustomEmoji[] {
    // The same number of animated ones may come from another version of the host.
    if (!Array.isArray(value) || value.length > 2 * MAX_EMOJI) throw new Error("Invalid emoji list");
    const emojis = value.map(parseEmoji);
    if (new Set(emojis.map(({ id }) => id)).size !== emojis.length) throw new Error("Duplicate emoji");
    return emojis;
}

// An unknown version hides the feature. The rest still works.
export function parseExpressions(metadata: unknown): Expressions | undefined {
    if (!record(metadata)) return;
    const api = metadata.memberDiscordApi;
    if (!record(api) || api.version !== 1 || typeof api.guildId !== "string" || !/^[1-9][0-9]{0,19}$/.test(api.guildId)) return;
    const capability = (value: unknown) => record(value) && Object.keys(value).length === 2 && value.version === 1 &&
        typeof value.change === "boolean" ? { change: value.change } : undefined;
    const emoji = capability(metadata.memberEmoji), roleIcons = capability(metadata.memberRoleIcons);
    const stickers = capability(metadata.memberStickers), banner = capability(metadata.memberBanner);
    return emoji || roleIcons || stickers || banner ? {
        guildId: api.guildId, ...emoji && { emoji }, ...roleIcons && { roleIcons }, ...stickers && { stickers }, ...banner && { banner }
    } : undefined;
}
