// The audit log of a community. docs/audit-log.md says what each field means.
import { ForbiddenResponse, UnauthorizedResponse } from "./chat";
import { type FeatureSession, requestTable, validMember } from "./membershipFeature";
import { RateLimitedResponse } from "./rateLimit";
import { identifier, record } from "./validation";

export type AuditValue = string | number | boolean;
export interface AuditChange {
    key: string;
    // What has the value, if the entry itself has no target.
    targetId?: string;
    // The role or member that a channel's rule is for, or the role of a member.
    aboutId?: string;
    old?: AuditValue;
    new?: AuditValue;
}
export interface AuditEntry {
    id: string;
    action: number;
    userId: string | null;
    targetId: string | null;
    channelId?: string;
    count?: string;
    reason?: string;
    changes: AuditChange[];
    cut: boolean;
}
export interface AuditPage { entries: AuditEntry[]; next: string | null; }
export interface AuditQuery { before?: string; actor?: string; action?: number; }

const PAGE_SIZE = 50;
const MAX_ID = (1n << 63n) - 1n;

// The upper bits of an ID are milliseconds since 2015, as in Discord's.
export const auditTime = (id: string) => Number(BigInt(id) >> 22n) + 1_420_070_400_000;

function entryId(value: unknown): value is string {
    return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_ID;
}

function whole(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 65_535;
}

function queryPath({ before, actor, action }: AuditQuery) {
    const fields = [before && "before=" + before, actor && "actor=" + actor, action && "action=" + action, "limit=" + PAGE_SIZE];
    return "/audit-log?" + fields.filter(Boolean).join("&");
}

function validQuery(query: unknown): query is AuditQuery {
    return record(query) && [Object.prototype, null].includes(Object.getPrototypeOf(query)) && Object.keys(query).every(key => ["before", "actor", "action"].includes(key)) &&
        (query.before === undefined || entryId(query.before)) && (query.actor === undefined || validMember(query.actor)) &&
        (query.action === undefined || whole(query.action));
}

export const auditRequests = requestTable({
    method: "GET",
    // Only what queryPath() writes, in its order.
    allows(communityId, path, body) {
        const start = "/v1/communities/" + communityId;
        if (body !== undefined || path.length > start.length + 120 || !path.startsWith(start + "/audit-log?")) return false;
        const { before, actor, action } = Object.fromEntries(new URLSearchParams(path.split("?")[1]));
        const query = { before, actor, action: action === undefined ? undefined : Number(action) };
        return validQuery(query) && path === start + queryPath(query);
    }
});

function invalid(): never {
    throw new Error("Invalid audit log");
}

function text(value: unknown, limit: number) {
    return typeof value === "string" && value.length <= limit * 2 && Array.from(value).length <= limit && !/\p{Cs}/u.test(value) ? value : invalid();
}

function reason(value: unknown) {
    const line = text(value, 512);
    // Match Fields.valid_reason? so a valid reason cannot hide a whole page.
    const invisible = /[\u0020\u00A0\u00AD\u115F\u1160\u1680\u2000-\u200D\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]|\u034F|[\u180B-\u180F]|[\u17B4-\u17B5]|[\uFE00-\uFE0F]/gu;
    return !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(line) && line.replace(invisible, "") ? line : invalid();
}

function auditValue(value: unknown): AuditValue {
    if (typeof value === "boolean" || typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= Number(MAX_ID)) return value;
    return text(value, 256);
}

function auditChange(doc: unknown): AuditChange {
    if (!record(doc) || typeof doc.key !== "string" || !/^[$A-Za-z0-9_]{1,64}$/.test(doc.key)) return invalid();
    const [hasOld, hasNew] = ["old_value", "new_value"].map(name => Object.hasOwn(doc, name));
    if (!hasOld && !hasNew) return invalid();
    return {
        key: doc.key,
        ...doc.target_id !== undefined && { targetId: identifier(doc.target_id) },
        ...doc.about_id !== undefined && { aboutId: identifier(doc.about_id) },
        ...hasOld && { old: auditValue(doc.old_value) }, ...hasNew && { new: auditValue(doc.new_value) }
    };
}

// A host may be newer. Its actions, keys and further fields are no error.
function auditEntry(doc: unknown): AuditEntry {
    if (!record(doc) || !entryId(doc.id) || !whole(doc.action_type) || doc.user_id !== null && !validMember(doc.user_id)) return invalid();
    const options = doc.options === undefined ? {} : record(doc.options) ? doc.options : invalid();
    const changes = doc.changes === undefined ? [] : Array.isArray(doc.changes) && doc.changes.length >= 1 && doc.changes.length <= 25 ? doc.changes : invalid();
    if (options.count !== undefined && !entryId(options.count) || doc.cut !== undefined && doc.cut !== true) return invalid();
    return {
        id: doc.id, action: doc.action_type, userId: doc.user_id,
        targetId: doc.target_id === null ? null : identifier(doc.target_id),
        ...options.channel_id !== undefined && { channelId: identifier(options.channel_id) },
        ...options.count !== undefined && { count: options.count },
        ...doc.reason !== undefined && { reason: reason(doc.reason) },
        changes: changes.map(auditChange), cut: doc.cut === true
    };
}

function auditPage(doc: unknown, { before, actor, action }: AuditQuery): AuditPage {
    if (!record(doc) || !Array.isArray(doc.entries) || doc.entries.length > PAGE_SIZE || doc.next !== null && !entryId(doc.next)) return invalid();
    let last = before === undefined ? MAX_ID + 1n : BigInt(before);
    const entries = doc.entries.map(item => {
        const entry = auditEntry(item);
        if (BigInt(entry.id) >= last || actor !== undefined && actor !== entry.userId || action !== undefined && action !== entry.action) invalid();
        last = BigInt(entry.id);
        return entry;
    });
    // Always further back, so that reading on ends.
    if (doc.next !== null) {
        const cursor = BigInt(doc.next);
        if (actor === undefined && action === undefined ? !entries.length || cursor !== last :
            cursor > last || !entries.length && cursor === last) invalid();
    }
    return { entries, next: doc.next };
}

export function createAudit({ base, status, stop, currentMember, send }: FeatureSession) {
    let waiting = false, until = 0;
    return {
        // Undefined means that this member may not see it.
        async auditLog(memberId: string, query: unknown = {}): Promise<AuditPage | undefined> {
            if (!validQuery(query)) throw new Error("Invalid audit log request");
            if (!currentMember(memberId)) throw new Error("No member session");
            if (waiting) throw new Error("An audit log request is already running");
            const remaining = Math.ceil(until - performance.now());
            if (remaining > 0) throw new RateLimitedResponse({ retryAfterMs: remaining, slowmode: false });
            const response = send({ path: base + queryPath(query), method: "GET", limit: 1024 * 1024 });
            if (!response) {
                stop("expired");
                throw new Error("No member session");
            }
            waiting = true;
            try {
                const page = auditPage(await response, query);
                if (status().state !== "active" || !currentMember(memberId)) throw new Error("No member session");
                return page;
            } catch (error) {
                if (error instanceof ForbiddenResponse) return undefined;
                if (error instanceof RateLimitedResponse) until = error.limited.until;
                if (error instanceof UnauthorizedResponse) stop("disconnected");
                throw error;
            } finally {
                waiting = false;
            }
        }
    };
}
