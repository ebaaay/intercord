import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, TooLargeResponse, UnauthorizedResponse, UnreadyResponse } from "./chat";
import { attachmentSize, decodeAttachment } from "./attachment";
import { MAX_ICON_BYTES } from "./communityIconCache";
import { imagePreviewSize } from "./imagePreview";
import { type FeatureSession, fields, requestTable, route, validRequestId } from "./membershipFeature";
import { iconHash } from "./protocol";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { record } from "./validation";

export type IconResult =
    | { state: "saved"; icon: string | null; }
    | { state: "limited"; seconds: number; }
    // After "unavailable" and "indeterminate" the picture may have been stored.
    // The same call with the same request ID is safe to repeat.
    | { state: "conflict" | "denied" | "invalid" | "large" | "busy" | "unauthorized" | "unavailable" | "indeterminate"; };

export const iconRequests = requestTable(route("PUT", "/settings/icon", fields("from", "request_id", "data")));

// Only what the settings page draws: one still, square PNG of at most 512 pixels.
function validPicture(data: unknown): data is string {
    try {
        if (attachmentSize(data) > MAX_ICON_BYTES) return false;
        const { width, height } = imagePreviewSize(decodeAttachment(data as string), "image/png");
        return width === height && width <= 512;
    } catch {
        return false;
    }
}

export function createIcon({ base, stop, currentMember, send }: FeatureSession) {
    // `from` is the hash that this member saw. Without data the picture is removed.
    async function changeIcon(memberId: string, from: unknown, data: unknown, requestId: unknown): Promise<IconResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        if (from !== null && !iconHash(from) || data !== null && !validPicture(data) || !validRequestId(requestId)) return { state: "invalid" };
        try {
            const response = send({
                path: base + "/settings/icon", method: "PUT", limit: 16 * 1024, upload: requestId,
                body: { from, request_id: requestId, data }
            });
            if (!response) {
                stop("expired");
                return { state: "unauthorized" };
            }
            const result = await response;
            if (!record(result) || Object.keys(result).length !== 3 || typeof result.changed !== "boolean" || typeof result.retry !== "boolean" ||
                (data === null ? result.icon !== null : !iconHash(result.icon))) return { state: "indeterminate" };
            return { state: "saved", icon: result.icon as string | null };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof UntimedLimitResponse) return { state: "busy" };
            if (error instanceof TooLargeResponse) return { state: "large" };
            if (error instanceof InvalidResponse || error instanceof BadRequestResponse) return { state: "invalid" };
            if (error instanceof UnreadyResponse || error instanceof NotFoundResponse) return { state: "unavailable" };
            return { state: "indeterminate" };
        }
    }

    return { changeIcon };
}
