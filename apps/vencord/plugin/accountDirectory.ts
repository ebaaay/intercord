import { parseAddress } from "./protocol.ts";

export type JoinedCommunity = {
    origin: string;
    communityId: string;
    domain: string;
    slug?: string;
    name: string;
    state: "joined" | "left" | "offline";
    lastSeen: string;
};

export type AccountDirectoryDocument = {
    version: 1;
    accountId: string;
    communities: JoinedCommunity[];
    revision?: number;
};

export type AccountBookmarks = Record<string, JoinedCommunity[]>;

export type AccountDirectoryTransport = {
    load: (accountId: string, signal?: AbortSignal) => Promise<unknown>;
    save: (accountId: string, document: AccountDirectoryDocument, expectedRevision: number,
        signal?: AbortSignal) => Promise<unknown>;
};

export class AccountDirectoryConflict extends Error {
    constructor() {
        super("Account directory changed while it was being updated");
        this.name = "AccountDirectoryConflict";
    }
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const memberNamePattern = /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;

function validOrigin(value: unknown): value is string {
    if (typeof value !== "string") return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password && !url.pathname.slice(1) &&
            !url.search && !url.hash && !!url.hostname;
    } catch {
        return false;
    }
}

function validBookmark(value: unknown): value is JoinedCommunity {
    if (!value || typeof value !== "object") return false;
    const row = value as Record<string, unknown>;
    const keys = Object.keys(row).sort();
    if (keys.join(",") !== "communityId,domain,lastSeen,name,origin,state" &&
        keys.join(",") !== "communityId,domain,lastSeen,name,origin,slug,state") return false;
    if (!validOrigin(row.origin) || typeof row.domain !== "string" || row.domain.length < 1 ||
        typeof row.communityId !== "string" || !idPattern.test(row.communityId) ||
        typeof row.name !== "string" || !row.name.trim() || row.name.length > 100 || memberNamePattern.test(row.name) ||
        !["joined", "left", "offline"].includes(row.state as string) || typeof row.lastSeen !== "string") return false;
    if ("slug" in row && (typeof row.slug !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.slug))) return false;
    try {
        if (Number.isNaN(Date.parse(row.lastSeen))) return false;
    } catch {
        return false;
    }
    return true;
}

export function parseAccountDirectory(document: unknown, accountId: string): AccountDirectoryDocument {
    if (!document || typeof document !== "object") throw new Error("Invalid account directory");
    const row = document as Record<string, unknown>;
    const keys = Object.keys(row).sort().join(",");
    if (keys !== "accountId,communities,version" && keys !== "accountId,communities,revision,version") {
        throw new Error("Invalid account directory");
    }
    if (row.version !== 1 || row.accountId !== accountId || !Array.isArray(row.communities) || row.communities.length > 1024 ||
        ("revision" in row && (typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0))) {
        throw new Error("Invalid account directory");
    }
    const communities = row.communities.map(value => {
        if (!validBookmark(value)) throw new Error("Invalid account directory");
        return value;
    });
    const seen = new Set<string>();
    for (const community of communities) {
        const key = `${community.origin}\u0000${community.communityId}`;
        if (seen.has(key)) throw new Error("Invalid account directory");
        seen.add(key);
    }
    communities.sort((a, b) => key(a).localeCompare(key(b)));
    return { version: 1, accountId, communities, ...(typeof row.revision === "number" ? { revision: row.revision } : {}) };
}

function key(row: JoinedCommunity) {
    return `${row.origin}\u0000${row.communityId}`;
}

function accountKey(accountId: string) {
    if (!/^[0-9]{1,32}$/.test(accountId)) throw new Error("Invalid account ID");
    return accountId;
}

export function accountBookmarks(value: unknown, accountId: string): JoinedCommunity[] {
    accountKey(accountId);
    if (Array.isArray(value)) {
        return parseAccountDirectory({ version: 1, accountId, communities: value }, accountId).communities;
    }
    if (!value || typeof value !== "object" || Object.keys(value).some(id => !/^\d{1,32}$/.test(id))) {
        throw new Error("Invalid account bookmarks");
    }
    const rows = (value as Record<string, unknown>)[accountId];
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) throw new Error("Invalid account bookmarks");
    return parseAccountDirectory({ version: 1, accountId, communities: rows }, accountId).communities;
}

export function setAccountBookmarks(value: unknown, accountId: string, communities: readonly JoinedCommunity[]): AccountBookmarks {
    accountKey(accountId);
    const checked = parseAccountDirectory({ version: 1, accountId, communities }, accountId).communities;
    const current = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const result: AccountBookmarks = {};
    for (const [id, rows] of Object.entries(current)) {
        if (!/^\d{1,32}$/.test(id) || !Array.isArray(rows)) throw new Error("Invalid account bookmarks");
        result[id] = parseAccountDirectory({ version: 1, accountId: id, communities: rows }, id).communities;
    }
    result[accountId] = checked;
    return result;
}

function stateRank(state: JoinedCommunity["state"]) {
    return state === "left" ? 3 : state === "joined" ? 2 : 1;
}

function newer(a: JoinedCommunity, b: JoinedCommunity) {
    const time = Date.parse(a.lastSeen) - Date.parse(b.lastSeen);
    return time > 0 || (time === 0 && stateRank(a.state) >= stateRank(b.state)) ? a : b;
}

function sameDocument(a: AccountDirectoryDocument, b: AccountDirectoryDocument) {
    return a.accountId === b.accountId && a.communities.length === b.communities.length &&
        a.communities.every((row, index) => {
            const other = b.communities[index];
            return key(row) === key(other) && row.domain === other.domain && row.name === other.name &&
                row.state === other.state && row.lastSeen === other.lastSeen && row.slug === other.slug;
        });
}

export function mergeAccountDirectory(local: AccountDirectoryDocument, remote: AccountDirectoryDocument): AccountDirectoryDocument {
    if (local.accountId !== remote.accountId) throw new Error("Account directory account mismatch");
    const merged = new Map<string, JoinedCommunity>();
    for (const row of remote.communities) merged.set(key(row), row);
    for (const row of local.communities) {
        const previous = merged.get(key(row));
        merged.set(key(row), previous ? newer(row, previous) : row);
    }
    const communities = [...merged.values()].sort((a, b) => key(a).localeCompare(key(b)));
    return { version: 1, accountId: local.accountId, communities, revision: remote.revision ?? 0 };
}

export async function syncAccountDirectory(accountId: string, local: AccountDirectoryDocument,
    transport: AccountDirectoryTransport, signal?: AbortSignal): Promise<AccountDirectoryDocument> {
    const localDocument = parseAccountDirectory(local, accountId);
    for (let attempt = 0; attempt < 2; attempt++) {
        const remote = parseAccountDirectory(await transport.load(accountId, signal), accountId);
        const merged = mergeAccountDirectory(localDocument, remote);
        if (sameDocument(merged, remote)) return remote;
        try {
            return parseAccountDirectory(await transport.save(accountId, merged, remote.revision ?? 0, signal), accountId);
        } catch (error) {
            if (!(error instanceof AccountDirectoryConflict) || attempt === 1) throw error;
        }
    }
    throw new AccountDirectoryConflict();
}

function directoryOrigin(endpoint: string) {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Account directory endpoint must be a bare HTTPS origin");
    }
    return url;
}

async function jsonResponse(response: Response) {
    if (response.status === 409) throw new AccountDirectoryConflict();
    if (!response.ok) throw new Error(`Account directory request failed (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 256 * 1024) throw new Error("Account directory response is too large");
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export function httpAccountDirectory(endpoint: string, fetcher: typeof fetch = fetch): AccountDirectoryTransport {
    const origin = directoryOrigin(endpoint).toString().replace(/\/$/, "");
    const path = (accountId: string) => `${origin}/v1/accounts/${encodeURIComponent(accountId)}/communities`;
    return {
        async load(accountId, signal) {
            return jsonResponse(await fetcher(path(accountId), { method: "GET", credentials: "include", redirect: "error", signal }));
        },
        async save(accountId, document, expectedRevision, signal) {
            return jsonResponse(await fetcher(path(accountId), {
                method: "PUT", credentials: "include", redirect: "error", signal,
                headers: { "content-type": "application/json", "if-match": `"${expectedRevision}"` },
                body: JSON.stringify(document)
            }));
        }
    };
}

export function upsertCommunity(communities: readonly JoinedCommunity[], next: JoinedCommunity): JoinedCommunity[] {
    if (!validBookmark(next)) throw new Error("Invalid community bookmark");
    const key = `${next.origin}\u0000${next.communityId}`;
    const result = communities.filter(row => `${row.origin}\u0000${row.communityId}` !== key);
    return [...result, next];
}

export function markCommunityLeft(communities: readonly JoinedCommunity[], origin: string, communityId: string, lastSeen: string): JoinedCommunity[] {
    const current = communities.find(row => row.origin === origin && row.communityId === communityId);
    if (!current) return [...communities];
    return upsertCommunity(communities, { ...current, state: "left", lastSeen });
}

export function bookmarkFromAddress(address: string, origin: string, communityId: string, name: string, state: JoinedCommunity["state"], lastSeen: string): JoinedCommunity {
    const { domain, slug } = parseAddress(address);
    const bookmark = { origin, communityId, domain, ...(slug ? { slug } : {}), name, state, lastSeen };
    if (!validBookmark(bookmark)) throw new Error("Invalid community bookmark");
    return bookmark;
}
