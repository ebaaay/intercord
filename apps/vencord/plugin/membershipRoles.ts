import { ForbiddenResponse, InvalidResponse, NonceConflict, TooLargeResponse, UnauthorizedResponse } from "./chat";
import type { FeatureSession } from "./membershipFeature";
import { RateLimitedResponse } from "./rateLimit";
import { parseRoleCatalog, type RoleCatalog, type RoleReplacementResult, type RoleSnapshot, serializeRoles } from "./roleCatalog";
import { record } from "./validation";

const LIMIT = 1_048_576;

export function createRoles({ base, status, stop, currentMember, send }: FeatureSession) {
    let saving = false;

    async function read(): Promise<RoleCatalog> {
        const response = send({ path: base + "/roles", method: "GET", limit: LIMIT });
        if (!response) {
            stop("expired");
            throw new UnauthorizedResponse("No member session");
        }
        const doc = await response;
        if (status().state !== "active") throw new UnauthorizedResponse("No member session");
        return parseRoleCatalog(doc);
    }

    // Undefined when this member may not manage roles.
    async function ownerRoles(memberId: string): Promise<RoleSnapshot | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        try {
            return (await read()).snapshot;
        } catch (error) {
            if (error instanceof ForbiddenResponse) return undefined;
            if (error instanceof UnauthorizedResponse) stop("disconnected");
            throw error;
        }
    }

    // The host's answer decides. Until it has one, a request that was sent may
    // have been saved.
    async function replace(memberId: string, revision: number, edits: unknown): Promise<RoleReplacementResult> {
        let sent = false;
        try {
            const catalog = await read();
            if (catalog.snapshot.revision !== revision) return { state: "conflict" };
            let body: ReturnType<typeof serializeRoles>;
            try {
                body = serializeRoles(catalog, edits, memberId);
            } catch {
                return { state: "invalid" };
            }
            const response = send({ path: base + "/roles", method: "PUT", limit: LIMIT, body });
            if (!response) return { state: "unauthorized" };
            sent = true;
            const result = await response;
            return record(result) && Object.keys(result).length === 1 && result.revision === revision + 1
                ? { state: "saved", revision: revision + 1 } : { state: "indeterminate" };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof InvalidResponse || error instanceof TooLargeResponse) return { state: "invalid" };
            // The host says that it did not do it.
            if (error instanceof RateLimitedResponse) return { state: "unavailable" };
            return { state: sent ? "indeterminate" : "unavailable" };
        }
    }

    async function replaceRoles(memberId: string, revision: number, edits: unknown): Promise<RoleReplacementResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        // The first save may still arrive, so a second one has no known base.
        if (saving) return { state: "indeterminate" };
        saving = true;
        try {
            return await replace(memberId, revision, edits);
        } finally {
            saving = false;
        }
    }

    return { ownerRoles, replaceRoles };
}
