import { type EditableChannel, type OwnerChannelSnapshot, parseOwnerChannels, type RawChannel, serializeChannels } from "./channelCatalog";
import { ForbiddenResponse, InvalidResponse, NonceConflict, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { type FeatureSession, fields, noBody, requestTable, route } from "./membershipFeature";
import { record } from "./validation";

export type ChannelReplacementResult =
    | { state: "saved"; revision: number; }
    | { state: "conflict"; }
    | { state: "denied" | "invalid" | "unauthorized" | "unavailable" | "indeterminate"; };

// Roles and channels are one record on the host, with one revision. The role
// settings in membershipRoles.ts share this table, so that reading it has one owner.
export const channelRequests = requestTable(
    route("GET", "/roles", noBody),
    route("PUT", "/roles", fields("revision", "roles", "assignments", "channels")),
    route("PUT", "/channels", fields("revision", "channels"))
);

export function createChannels({ base, status, stop, currentMember, send }: FeatureSession) {
    let channelMutation: Promise<ChannelReplacementResult> | undefined;

    async function ownerCatalog(memberId: string): Promise<{ raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({
            path: base + "/roles", method: "GET", limit: 1_048_576
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            if (status().state !== "active") throw new Error("No member session");
            return parseOwnerChannels(result);
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) return undefined;
            throw new Error("Owner channel catalog request failed", { cause: error });
        }
    }

    async function replaceChannels(memberId: string, expectedRevision: number, edits: EditableChannel[]): Promise<ChannelReplacementResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        if (channelMutation) return { state: "indeterminate" };
        const pending = (async (): Promise<ChannelReplacementResult> => {
            let catalog: { raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } | undefined;
            let preflight = true;
            try {
                try {
                    catalog = await ownerCatalog(memberId);
                } catch (error) {
                    if (error instanceof UnauthorizedResponse) {
                        stop("disconnected");
                        return { state: "unauthorized" };
                    }
                    if (error instanceof ForbiddenResponse) return { state: "denied" };
                    return { state: "unavailable" };
                }
                if (!catalog) return { state: "denied" };
                if (catalog.snapshot.revision !== expectedRevision) return { state: "conflict" };
                let channels: ReturnType<typeof serializeChannels>;
                try {
                    channels = serializeChannels(catalog.raw, edits);
                } catch {
                    return { state: "invalid" };
                }
                const response = send({
                    path: base + "/channels", method: "PUT",
                    limit: 1_048_576, body: { revision: expectedRevision, channels }
                });
                if (!response) return { state: "unauthorized" };
                preflight = false;
                const result = await response;
                if (!record(result) || Object.keys(result).length !== 1 || typeof result.revision !== "number" ||
                    !Number.isSafeInteger(result.revision) || result.revision !== expectedRevision + 1) {
                    return { state: "indeterminate" };
                }
                return { state: "saved", revision: result.revision };
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    return { state: "unauthorized" };
                }
                if (error instanceof NonceConflict) return { state: "conflict" };
                if (error instanceof ForbiddenResponse) return { state: "denied" };
                if (error instanceof InvalidResponse || error instanceof TooLargeResponse) return { state: "invalid" };
                if (preflight) return { state: "unavailable" };
                return { state: "indeterminate" };
            }
        })();
        const tracked = pending.finally(() => {
            if (channelMutation === tracked) channelMutation = undefined;
        });
        channelMutation = tracked;
        return tracked;
    }

    return { ownerCatalog, replaceChannels };
}
