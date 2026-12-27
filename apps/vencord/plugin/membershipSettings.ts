import { ForbiddenResponse, InvalidResponse, NonceConflict, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { type FeatureSession, fields, noBody, requestTable, route, validRequestId, validRevision } from "./membershipFeature";
import { MAX_DESCRIPTION, MAX_NAME, textProblem } from "./protocol";
import { RateLimitedResponse } from "./rateLimit";
import { record } from "./validation";

export type SettingsValues = {
    name: string;
    description: string | null;
    // Whether people can join without an invite.
    direct: boolean;
};
export type CommunitySettings = SettingsValues & { revision: number; };
export type SettingsResult =
    | { state: "saved"; revision: number; }
    | { state: "limited"; seconds: number; }
    | { state: "conflict" | "denied" | "invalid" | "unauthorized" | "indeterminate"; };

export const settingsRequests = requestTable(
    route("GET", "/settings", noBody),
    route("PUT", "/settings", fields("revision", "from", "name", "description", "direct", "request_id"))
);

// The stored text may be older than the rules for saving. The editor shows it
// and says what is wrong with it.
function validSettings(doc: unknown): doc is CommunitySettings {
    return record(doc) && Object.keys(doc).length === 4 && validRevision(doc.revision) && typeof doc.direct === "boolean" &&
        typeof doc.name === "string" && doc.name.length <= 1024 &&
        (doc.description === null || typeof doc.description === "string" && doc.description.length <= 1024);
}

function parseSettings(doc: unknown): CommunitySettings {
    if (!validSettings(doc)) throw new Error("Invalid community settings");
    return { revision: doc.revision, name: doc.name, description: doc.description, direct: doc.direct };
}

function validValues(values: unknown): values is SettingsValues {
    return record(values) && Object.keys(values).length === 3 && typeof values.direct === "boolean" &&
        typeof values.name === "string" && !textProblem(values.name, MAX_NAME) &&
        (values.description === null || typeof values.description === "string" && !textProblem(values.description, MAX_DESCRIPTION));
}

export function createSettings({ base, status, stop, currentMember, send }: FeatureSession) {
    // Undefined means that this member may not change the settings.
    async function readSettings(memberId: string): Promise<CommunitySettings | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({ path: base + "/settings", method: "GET", limit: 16 * 1024 });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const settings = parseSettings(await response);
            if (status().state !== "active") throw new Error("No member session");
            return settings;
        } catch (error) {
            if (error instanceof ForbiddenResponse) return undefined;
            if (error instanceof UnauthorizedResponse) stop("disconnected");
            throw error;
        }
    }

    // `before` is what readSettings returned. The host refuses the save if it has
    // other values now. After "indeterminate", the same call is safe to repeat:
    // the host answers for the first attempt if that was saved.
    async function saveSettings(memberId: string, before: unknown, values: unknown, requestId: unknown): Promise<SettingsResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        if (!validSettings(before) || !validValues(values) || !validRequestId(requestId)) return { state: "invalid" };
        const { name, description, direct } = values;
        const { revision, ...from } = before;
        try {
            const response = send({
                path: base + "/settings", method: "PUT", limit: 16 * 1024,
                body: { revision, from, name, description, direct, request_id: requestId }
            });
            if (!response) {
                stop("expired");
                return { state: "unauthorized" };
            }
            const result = await response;
            if (!record(result) || Object.keys(result).length !== 2 || typeof result.retry !== "boolean" ||
                !validRevision(result.revision) || result.revision !== revision && result.revision !== revision + 1) {
                return { state: "indeterminate" };
            }
            return { state: "saved", revision: result.revision };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof InvalidResponse || error instanceof TooLargeResponse) return { state: "invalid" };
            return { state: "indeterminate" };
        }
    }

    return { readSettings, saveSettings };
}
