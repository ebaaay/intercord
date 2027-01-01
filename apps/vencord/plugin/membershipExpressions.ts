// Custom emoji, stickers, the icons of roles and the banner, as the member who is signed in.
import { attachmentSize, decodeAttachment } from "./attachment";
import { BadRequestResponse, ForbiddenResponse, FullResponse, InvalidResponse, NotFoundResponse, TooLargeResponse, UnauthorizedResponse } from "./chat";
import type { IconImage } from "./communityIconCache";
import { type ExpressionAction, type ExpressionResult, MAX_LARGE_BYTES, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE, MAX_STICKER_SIDE, parseEmoji, parseEmojis, parseSticker, parseStickers, type PictureAnswer, pictureLimit, type PictureName, picturePath, validEmojiName, validWords } from "./expressions";
import { imagePreviewSize } from "./imagePreview";
import { type FeatureRequest, type FeatureSession, fields, noBody, requestTable, type RequestRule } from "./membershipFeature";
import { validEmoji } from "./membershipReactions";
import { iconHash } from "./protocol";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { record } from "./validation";

const id = "[1-9][0-9]{0,19}", png = "data:image/png;base64,";
const LIST_LIMIT = 128 * 1024;
const UNTIMED_WAIT_MS = 5000;
const encoded = (bytes: number) => 4 * Math.ceil(bytes / 3);

const image = (value: unknown) => typeof value === "string" && value.startsWith(png) && value.length <= png.length + encoded(MAX_PICTURE_BYTES);
const banner = (value: unknown) => value === null || typeof value === "string" && /^data:image\/(?:png|jpeg);base64,/.test(value) &&
    value.length <= png.length + 1 + encoded(MAX_LARGE_BYTES);
// The transport sends it as a form, whose file is this PNG.
const form = (value: unknown) => {
    if (!record(value)) return false;
    const { file, description = null, ...words } = value;
    return typeof file === "string" && file.length <= encoded(MAX_LARGE_BYTES) && validWords({ ...words, description });
};
// The guild in the path is this community's own. The core adds the origin, and a
// host knows no other guild.
const guild = (method: RequestRule["method"], path: string, body: (body: unknown) => boolean): RequestRule => {
    const whole = new RegExp(`^/api/v10/guilds/${id}${path}$`);
    return { method, allows: (_community, path, value) => whole.test(path) && body(value) };
};

export const expressionRequests = requestTable(
    guild("GET", "/emojis", noBody),
    guild("POST", "/emojis", body => fields("name", "image")(body) && record(body) && validEmojiName(body.name) && image(body.image)),
    guild("PATCH", `/emojis/${id}`, body => fields("name")(body) && record(body) && validEmojiName(body.name)),
    guild("DELETE", `/emojis/${id}`, noBody),
    guild("PATCH", `/roles/${id}`, body => record(body) && (fields("icon")(body) ? image(body.icon)
        : fields("unicode_emoji")(body) ? validEmoji(body.unicode_emoji)
            : fields("icon", "unicode_emoji")(body) && body.icon === null && body.unicode_emoji === null)),
    guild("GET", "/stickers", noBody),
    guild("POST", "/stickers", form),
    guild("PATCH", `/stickers/${id}`, validWords),
    guild("DELETE", `/stickers/${id}`, noBody),
    guild("PATCH", "", body => fields("banner")(body) && record(body) && banner(body.banner)),
    {
        method: "GET", allows(community, path, body) {
            const base = "/v1/communities/" + community;
            const [, kind, first, second, hash] = path.startsWith(base) ? path.slice(base.length).split("/") : [];
            const name = kind === "emojis" ? { emoji: first } : kind === "stickers" ? { sticker: first } : kind === "banner" ? { banner: first } :
                kind === "card-pictures" ? { channel: first, message: second, hash } : { role: first, hash: second };
            return body === undefined && !!picturePath(name) && path === base + picturePath(name);
        }
    }
);

// Only what the view draws: one still picture.
function validPicture(data: unknown, bytes = MAX_PICTURE_BYTES, side = MAX_PICTURE_SIDE, type = "image/png"): data is string {
    try {
        if (attachmentSize(data) > bytes) return false;
        const { width, height } = imagePreviewSize(decodeAttachment(data as string), type);
        return width <= side && height <= side;
    } catch {
        return false;
    }
}

const snowflake = (value: unknown): value is string => typeof value === "string" && new RegExp(`^${id}$`).test(value);

function command(action: ExpressionAction): FeatureRequest | undefined {
    if (!record(action) || !snowflake(action.guildId)) return;
    const base = "/api/v10/guilds/" + action.guildId, emojis = base + "/emojis", stickers = base + "/stickers";
    switch (action.action) {
        case "list": return { path: emojis, method: "GET", limit: LIST_LIMIT };
        // The host first makes a new picture of it, which takes longer than other changes.
        case "add": return validPicture(action.data) && validEmojiName(action.name)
            ? { path: emojis, method: "POST", body: { name: action.name, image: png + action.data }, upload: crypto.randomUUID() } : undefined;
        case "rename": return snowflake(action.id) && validEmojiName(action.name)
            ? { path: emojis + "/" + action.id, method: "PATCH", body: { name: action.name } } : undefined;
        case "delete": return snowflake(action.id) ? { path: emojis + "/" + action.id, method: "DELETE" } : undefined;
        case "roleIcon": {
            const { role, icon } = action, path = base + "/roles/" + role;
            if (!snowflake(role)) return;
            if (icon === null) return { path, method: "PATCH", body: { icon: null, unicode_emoji: null } };
            if (!record(icon)) return;
            if ("data" in icon) return validPicture(icon.data) ? { path, method: "PATCH", body: { icon: png + icon.data }, upload: crypto.randomUUID() } : undefined;
            return validEmoji(icon.emoji) ? { path, method: "PATCH", body: { unicode_emoji: icon.emoji } } : undefined;
        }
        case "stickers": return { path: stickers, method: "GET", limit: LIST_LIMIT };
        case "addSticker": {
            const { words, data } = action;
            if (!validWords(words) || !validPicture(data, MAX_LARGE_BYTES, MAX_STICKER_SIDE)) return;
            const { description, ...rest } = words;
            return { path: stickers, method: "POST", body: { ...rest, ...description !== null && { description }, file: data }, upload: crypto.randomUUID() };
        }
        case "editSticker": return snowflake(action.id) && validWords(action.words)
            ? { path: stickers + "/" + action.id, method: "PATCH", body: action.words } : undefined;
        case "deleteSticker": return snowflake(action.id) ? { path: stickers + "/" + action.id, method: "DELETE" } : undefined;
        case "banner": {
            const { picture } = action;
            if (picture === null) return { path: base, method: "PATCH", body: { banner: null } };
            if (!record(picture) || picture.type !== "image/png" && picture.type !== "image/jpeg" ||
                !validPicture(picture.data, MAX_LARGE_BYTES, MAX_PICTURE_SIDE, picture.type)) return;
            return { path: base, method: "PATCH", body: { banner: `data:${picture.type};base64,${picture.data}` }, upload: crypto.randomUUID() };
        }
    }
}

// What the host says about the change, or nothing if that is not this change.
function saved(action: ExpressionAction, answer: unknown): ExpressionResult | undefined {
    if (action.action === "list") return { state: "list", emojis: parseEmojis(answer) };
    if (action.action === "stickers") return { state: "stickers", stickers: parseStickers(answer) };
    if (action.action === "delete" || action.action === "deleteSticker") return answer === undefined ? { state: "saved" } : undefined;
    if (action.action === "banner") {
        if (!record(answer) || answer.id !== action.guildId) return;
        const { banner } = answer;
        if (action.picture) return iconHash(banner) ? { state: "saved", banner } : undefined;
        return banner === null ? { state: "saved", banner } : undefined;
    }
    if (action.action === "addSticker" || action.action === "editSticker") {
        const sticker = parseSticker(answer), { words } = action;
        const same = sticker.name === words.name && sticker.tags === words.tags && sticker.description === words.description;
        return same && (action.action === "addSticker" || sticker.id === action.id) ? { state: "saved", sticker } : undefined;
    }
    if (action.action === "roleIcon") {
        if (!record(answer) || answer.id !== action.role) return;
        const { icon, unicode_emoji: emoji } = answer, wanted = action.icon;
        const right = wanted === null ? icon === null && emoji === null
            : "data" in wanted ? iconHash(icon) && emoji === null : icon === null && validEmoji(emoji);
        return right ? { state: "saved" } : undefined;
    }
    const emoji = parseEmoji(answer);
    if (emoji.name === action.name && (action.action === "add" || emoji.id === action.id)) return { state: "saved", emoji };
}

export function createExpressions({ base, stop, currentMember, send }: FeatureSession) {
    async function expressions(memberId: string, action: ExpressionAction): Promise<ExpressionResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        const request = command(action);
        if (!request) return { state: "invalid" };
        try {
            const response = send(request);
            if (!response) {
                stop("expired");
                return { state: "unauthorized" };
            }
            return saved(action, await response) ?? { state: "unclear" };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NotFoundResponse) return { state: "gone" };
            if (error instanceof FullResponse) return { state: "full" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof UntimedLimitResponse) return { state: "busy" };
            if (error instanceof TooLargeResponse) return { state: "large" };
            if (error instanceof InvalidResponse || error instanceof BadRequestResponse) return { state: "invalid" };
            return { state: "unclear" };
        }
    }

    async function expressionPicture(memberId: string, name: unknown): Promise<PictureAnswer> {
        const path = picturePath(name);
        if (!path || !currentMember(memberId)) return;
        try {
            return await send({ path: base + path, method: "GET", limit: pictureLimit(name as PictureName) }) as IconImage | undefined;
        } catch (error) {
            if (error instanceof UnauthorizedResponse) stop("disconnected");
            // The member's requests together were too many. That says nothing about the picture.
            if (error instanceof RateLimitedResponse) return { waitMs: error.limited.retryAfterMs };
            if (error instanceof UntimedLimitResponse) return { waitMs: UNTIMED_WAIT_MS };
            return error instanceof NotFoundResponse ? "missing" : undefined;
        }
    }

    return { expressions, expressionPicture };
}
