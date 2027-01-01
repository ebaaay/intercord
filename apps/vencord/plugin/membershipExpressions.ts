// Custom emoji and the icons of roles, as the member who is signed in.
import { attachmentSize, decodeAttachment } from "./attachment";
import { BadRequestResponse, ForbiddenResponse, FullResponse, InvalidResponse, NotFoundResponse, TooLargeResponse, UnauthorizedResponse } from "./chat";
import type { IconImage } from "./communityIconCache";
import { type CustomEmoji, type ExpressionAction, type ExpressionResult, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE, parseEmoji, parseEmojis, type PictureAnswer, picturePath, validEmojiName } from "./expressions";
import { imagePreviewSize } from "./imagePreview";
import { type FeatureRequest, type FeatureSession, fields, noBody, requestTable, type RequestRule } from "./membershipFeature";
import { validEmoji } from "./membershipReactions";
import { iconHash } from "./protocol";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { record } from "./validation";

const id = "[1-9][0-9]{0,19}", png = "data:image/png;base64,";
const LIST_LIMIT = 128 * 1024;
const UNTIMED_WAIT_MS = 5000;
const MAX_ENCODED = 4 * Math.ceil(MAX_PICTURE_BYTES / 3);

const image = (value: unknown) => typeof value === "string" && value.startsWith(png) && value.length <= png.length + MAX_ENCODED;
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
    {
        method: "GET", allows(community, path, body) {
            const base = "/v1/communities/" + community;
            const [, kind, first, hash] = path.startsWith(base) ? path.slice(base.length).split("/") : [];
            const name = kind === "emojis" ? { emoji: first } : { role: first, hash };
            return body === undefined && !!picturePath(name) && path === base + picturePath(name);
        }
    }
);

// Only what the view draws: one still PNG.
function validPicture(data: unknown): data is string {
    try {
        if (attachmentSize(data) > MAX_PICTURE_BYTES) return false;
        const { width, height } = imagePreviewSize(decodeAttachment(data as string), "image/png");
        return width <= MAX_PICTURE_SIDE && height <= MAX_PICTURE_SIDE;
    } catch {
        return false;
    }
}

const snowflake = (value: unknown): value is string => typeof value === "string" && new RegExp(`^${id}$`).test(value);

function command(action: ExpressionAction): FeatureRequest | undefined {
    if (!record(action) || !snowflake(action.guildId)) return;
    const base = "/api/v10/guilds/" + action.guildId, emojis = base + "/emojis";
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
    }
}

// What the host says about the change, or nothing if that is not this change.
function saved(action: ExpressionAction, answer: unknown): ExpressionResult | undefined {
    if (action.action === "list") return { state: "list", emojis: parseEmojis(answer) };
    if (action.action === "delete") return answer === undefined ? { state: "saved" } : undefined;
    if (action.action === "roleIcon") {
        if (!record(answer) || answer.id !== action.role) return;
        const { icon, unicode_emoji: emoji } = answer, wanted = action.icon;
        const right = wanted === null ? icon === null && emoji === null
            : "data" in wanted ? iconHash(icon) && emoji === null : icon === null && validEmoji(emoji);
        return right ? { state: "saved" } : undefined;
    }
    const emoji: CustomEmoji = parseEmoji(answer);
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
            return await send({ path: base + path, method: "GET", limit: MAX_PICTURE_BYTES }) as IconImage | undefined;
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
