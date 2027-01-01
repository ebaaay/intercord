// Custom emoji and role icons, in the main process and in the view. The host's
// rules are in docs/expressions.md. An ID or a hash only names a picture.
import type { IconImage } from "./communityIconCache";
import { iconHash } from "./protocol";
import { label, record, snowflake } from "./validation";

// A name is Discord's: letters, digits and underscores.
export const validEmojiName = (value: unknown): value is string => typeof value === "string" && /^\w{2,32}$/.test(value);
// As many still ones as the host takes.
export const MAX_EMOJI = 50;
// Uploads and stored pictures.
export const MAX_PICTURE_BYTES = 256 * 1024;
export const MAX_PICTURE_SIDE = 512;

export interface CustomEmoji {
    id: string;
    name: string;
    animated: boolean;
    // Who added it, only for members who may add or change emoji.
    user?: { id: string; name: string; };
}

export interface Expressions {
    guildId: string;
    // `change` says whether the host can take new pictures now.
    emoji?: { change: boolean; };
    roleIcons?: { change: boolean; };
}

export type ExpressionAction = { guildId: string; } & (
    | { action: "list"; }
    // `data` is a PNG.
    | { action: "add"; name: string; data: string; }
    | { action: "rename"; id: string; name: string; }
    | { action: "delete"; id: string; }
    // A PNG, a Unicode emoji, or null for neither.
    | { action: "roleIcon"; role: string; icon: { data: string; } | { emoji: string; } | null; }
);

export type ExpressionResult =
    | { state: "list"; emojis: CustomEmoji[]; }
    | { state: "saved"; emoji?: CustomEmoji; }
    | { state: "limited"; seconds: number; }
    // After "unclear" the change may have been made. Nothing of it can be repeated safely.
    | { state: "denied" | "gone" | "full" | "invalid" | "large" | "busy" | "unauthorized"; }
    // `unread`: the list could not be read again either.
    | { state: "unclear"; unread?: boolean; };

export type PictureName = { emoji: string; } | { role: string; hash: string; };
// "missing": the host answered and has no such picture any more. Without an answer there is nothing.
export type PictureAnswer = IconImage | "missing" | { waitMs: number; } | undefined;
export const pictureKey = (name: PictureName) => "emoji" in name ? "emoji:" + name.emoji : name.role + ":" + name.hash;

// The picture's name below the community, or nothing for what no host names.
export function picturePath(name: unknown) {
    if (!record(name)) return;
    if (Object.keys(name).length === 1 && typeof name.emoji === "string" && /^[1-9][0-9]{0,19}$/.test(name.emoji)) return "/emojis/" + name.emoji;
    if (Object.keys(name).length === 2 && typeof name.role === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(name.role) && iconHash(name.hash)) {
        return `/role-icons/${name.role}/${name.hash}`;
    }
}

export function parseEmoji(value: unknown): CustomEmoji {
    if (!record(value) || !validEmojiName(value.name) || typeof value.animated !== "boolean") throw new Error("Invalid emoji");
    const { user } = value;
    if (user !== undefined && !record(user)) throw new Error("Invalid emoji");
    return {
        id: snowflake(value.id), name: value.name, animated: value.animated,
        ...user && { user: { id: snowflake(user.id), name: label(user.global_name ?? user.username) } }
    };
}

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
    return emoji || roleIcons ? { guildId: api.guildId, ...emoji && { emoji }, ...roleIcons && { roleIcons } } : undefined;
}
