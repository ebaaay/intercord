import { ForbiddenResponse, FullResponse, InvalidResponse, NonceConflict, NotFoundResponse, UnauthorizedResponse } from "./chat";
import { type FeatureRequest, type FeatureSession, fields, noBody, requestTable, type RequestRule, route, validGeneration, validMember, validRequestId } from "./membershipFeature";
import { MAX_NAME, textProblem } from "./protocol";
import { RateLimitedResponse } from "./rateLimit";
import { record } from "./validation";

export type RoleValues = { name: string; color: string | null; hoist: boolean; permissions: string; };
export type Role = RoleValues & { id: string; position: number; editable: boolean; };
export type RoleSettings = { roles: Role[]; own: string; };
type Patch = Partial<RoleValues>;
export type RoleAction =
    | { action: "create"; values: RoleValues; }
    | { action: "update"; id: string; from: Patch; to: Patch; }
    | { action: "move"; from: string[]; to: string[]; }
    | { action: "delete"; id: string; }
    | { action: "member"; member: string; generation: number; role: string; give: boolean; };
export type RoleResult = RoleSettings | { state: "saved" | "conflict" | "denied" | "invalid" | "full" | "unauthorized" | "indeterminate"; }
    | { state: "limited"; seconds: number; };

const prefix = "/role-settings", limit = 1024 * 1024;
const id = (value: unknown): value is string => validRequestId(value) && !value.endsWith("\n");
const bits = (value: unknown): value is string =>
    typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && !value.endsWith("\n") && BigInt(value) < 1n << 64n;
export const roleColor = (value: unknown): value is string => typeof value === "string" && value.length === 7 && /^#[0-9a-f]{6}$/i.test(value);
const keys = ["name", "color", "hoist", "permissions"] as const;
function storedName(value: unknown) {
    if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return false;
    const length = Array.from(value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")).length;
    return length > 0 && length <= MAX_NAME;
}

function values(value: unknown, fresh = false): value is Patch {
    return record(value) && Object.entries(value).every(([field, item]) => {
        switch (field) {
            case "name": return fresh ? typeof item === "string" && !textProblem(item, MAX_NAME) : storedName(item);
            case "color": return item === null || roleColor(item);
            case "hoist": return typeof item === "boolean";
            case "permissions": return bits(item);
            default: return false;
        }
    });
}

const memberId = (value: unknown): value is string => validMember(value) && value.length === 45;

const order = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 249 &&
    value.every(role => id(role) && role !== "everyone") && new Set(value).size === value.length;

const body = (...names: string[]) => (doc: unknown): doc is Record<string, unknown> =>
    record(doc) && fields("requestId", ...names)(doc) && id(doc.requestId);

const roleRoute = (method: "PATCH" | "DELETE", validBody: (body: unknown) => boolean): RequestRule => ({
    method, allows(community, path, value) {
        const start = "/v1/communities/" + community + prefix + "/";
        return path.startsWith(start) && id(path.slice(start.length)) && validBody(value);
    }
});

export const roleRequests = requestTable(
    route("GET", prefix, noBody),
    route("POST", prefix, doc => body(...keys)(doc) && values(Object.fromEntries(keys.map(key => [key, doc[key]])), true)),
    roleRoute("PATCH", doc => body("from", "to")(doc) && values(doc.from) && values(doc.to, true) &&
        Object.keys(doc.from).length > 0 && Object.keys(doc.from).sort().join() === Object.keys(doc.to).sort().join()),
    route("PUT", prefix + "/order", doc => body("from", "to")(doc) && order(doc.from) && order(doc.to) &&
        doc.from.toSorted().join() === doc.to.toSorted().join()),
    roleRoute("DELETE", body()),
    {
        method: "PUT", allows(community, path, doc) {
            const start = "/v1/communities/" + community + prefix + "/members/";
            return path.startsWith(start) && memberId(path.slice(start.length)) && body("generation", "role", "give")(doc) &&
                validGeneration(doc.generation) && id(doc.role) && doc.role !== "everyone" && typeof doc.give === "boolean";
        }
    }
);

function parseRole(doc: unknown, listing: boolean): doc is Role {
    return record(doc) && fields("id", "position", ...keys, ...listing ? ["editable"] : [])(doc) &&
        id(doc.id) && typeof doc.position === "number" && Number.isInteger(doc.position) && doc.position >= 0 && doc.position < 250 &&
        (doc.id === "everyone") === (doc.position === 0) && (!listing || typeof doc.editable === "boolean") &&
        values(Object.fromEntries(keys.map(key => [key, doc[key]])));
}

function catalog(doc: unknown): doc is RoleSettings {
    return record(doc) && fields("roles", "own")(doc) && bits(doc.own) && Array.isArray(doc.roles) &&
        doc.roles.length >= 1 && doc.roles.length <= 250 && doc.roles.every(role => parseRole(role, true)) &&
        doc.roles.at(-1)?.id === "everyone" && new Set(doc.roles.map(role => role.id)).size === doc.roles.length &&
        doc.roles.every((role, index, all) => index === 0 || role.position < all[index - 1].position);
}

export function roleValues({ name, color, hoist, permissions }: RoleValues): RoleValues {
    return { name, color, hoist, permissions };
}

export function rolePatch(before: RoleValues, draft: RoleValues) {
    const next = roleValues({ ...draft, name: draft.name === before.name ? before.name : draft.name.trim() });
    const changed = keys.filter(key => before[key] !== next[key]);
    const pick = (role: RoleValues) => Object.fromEntries(changed.map(key => [key, role[key]])) as Patch;
    return { from: pick(before), to: pick(next) };
}

function command(path: string, action?: RoleAction, requestId?: string): FeatureRequest | undefined {
    if (!action) return { path, method: "GET" };
    switch (action.action) {
        case "create": return { path, method: "POST", body: { ...action.values, requestId } };
        case "move": return { path: path + "/order", method: "PUT", body: { from: action.from, to: action.to, requestId } };
        case "update": return id(action.id) ? { path: path + "/" + action.id, method: "PATCH", body: { from: action.from, to: action.to, requestId } } : undefined;
        case "member": return memberId(action.member) ? {
            path: path + "/members/" + action.member, method: "PUT",
            body: { generation: action.generation, role: action.role, give: action.give, requestId }
        } : undefined;
        case "delete": return id(action.id) ? { path: path + "/" + action.id, method: "DELETE", body: { requestId } } : undefined;
    }
}

export function createRoles({ id: community, base, status, currentMember, send, stop }: FeatureSession) {
    return async function roleSettings(member: string, action?: RoleAction, requestId?: string): Promise<RoleResult> {
        if (!currentMember(member)) return { state: "unauthorized" };
        try {
            const request = command(base + prefix, action, requestId);
            if (!request || !roleRequests.some(rule => rule.method === request.method && rule.allows(community, request.path, request.body))) {
                return { state: "invalid" };
            }
            const response = send({ ...request, limit });
            if (!response) return { state: "unauthorized" };
            const doc = await response;
            if (status().state !== "active") return { state: "unauthorized" };
            if (!action) return catalog(doc) ? doc : { state: "indeterminate" };
            const returnsRole = action.action === "create" || action.action === "update";
            if (record(doc) && fields("changed", "retry", ...returnsRole ? ["role"] : [])(doc) &&
                typeof doc.changed === "boolean" && typeof doc.retry === "boolean" && !(doc.retry && doc.changed) &&
                (!returnsRole || parseRole(doc.role, false) &&
                    (action.action === "create" ? /^role-[A-Za-z0-9_-]{22}$/.test(doc.role.id) && doc.role.position === 1 : doc.role.id === action.id))) {
                return { state: "saved" };
            }
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse || error instanceof NotFoundResponse) return { state: "denied" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof InvalidResponse) return { state: "invalid" };
            if (error instanceof FullResponse) return { state: "full" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
        }
        return { state: "indeterminate" };
    };
}
