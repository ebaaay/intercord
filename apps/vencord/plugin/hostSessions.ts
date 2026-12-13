import { parseAddress } from "./protocol";
import { identifier } from "./validation";

interface Scope {
    domain: string;
    origin: string;
    communityId: string;
    memberId: string;
}

interface Grant extends Omit<Scope, "domain"> {
    expiresAtMs: number;
    credential: string;
}

function canonicalDomain(domain: string) {
    try {
        return parseAddress(domain).domain === domain;
    } catch {
        return false;
    }
}

// Native process only. The caller must verify the host capability and obtain
// consent before creating a handle. This is not a wire format or an IPC API.
export function createHostSession(approved: Scope, grant: Grant) {
    if (typeof process === "undefined" || !process.versions?.node || "window" in globalThis) {
        throw new Error("Host sessions require the native process");
    }
    const { domain, origin, communityId, memberId } = approved;
    const { expiresAtMs } = grant;
    let credential: string | undefined = grant.credential;
    if (!canonicalDomain(domain) ||
        typeof origin !== "string" || !origin.startsWith("https://") || !canonicalDomain(origin.slice(8)) ||
        grant.origin !== origin || grant.communityId !== identifier(communityId) ||
        grant.memberId !== identifier(memberId) || memberId === "guest" ||
        !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() ||
        typeof credential !== "string" || !/^[!-~]+$/.test(credential)) {
        throw new Error("Invalid host session");
    }

    return {
        withCredential<T>(current: Scope, use: (credential: string) => T): T {
            // An observed expiry stays final even if the system clock moves back.
            if (Date.now() >= expiresAtMs) credential = undefined;
            if (!credential || current.domain !== domain || current.origin !== origin ||
                current.communityId !== communityId || current.memberId !== memberId) {
                throw new Error("Host session unavailable");
            }
            return use(credential);
        },
        clear() {
            credential = undefined;
        }
    };
}
