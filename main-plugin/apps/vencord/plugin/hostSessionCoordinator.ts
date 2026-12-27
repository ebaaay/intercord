import { createHostConsent } from "./hostConsent";
import { createHostSession } from "./hostSessions";
import { identifier, record } from "./validation";

interface Scope {
    accountId: string;
    domain: string;
    origin: string;
    communityId: string;
    memberId: string;
}

type Destination = Pick<Scope, "origin" | "communityId">;

interface Dependencies {
    now: () => number; // Native monotonic milliseconds, not a host timestamp.
    exchange: (destination: Destination) => Promise<unknown>;
    operate: (destination: Destination, credential: string) => undefined;
}

const MAX_REMAINING_MS = 3_600_000;

function destination({ origin, communityId }: Scope): Destination {
    return { origin, communityId };
}

// Private IdentityResume result, not a wire format. Never project local account
// data to the host or let the result choose a different member or destination.
function readGrant(result: unknown, scope: Scope) {
    if (!record(result) || !Object.hasOwn(result, "metadata") || !Object.hasOwn(result, "credential")) return;
    const { metadata, credential } = result;
    if (typeof credential !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(credential) || !record(metadata) ||
        !["origin", "community_id", "member_id", "remaining_ms"].every(key => Object.hasOwn(metadata, key))) return;
    const { origin, community_id: communityId, member_id: memberId, remaining_ms: remainingMs } = metadata;
    if (origin !== scope.origin || communityId !== scope.communityId || memberId !== scope.memberId ||
        typeof remainingMs !== "number" || !Number.isSafeInteger(remainingMs) ||
        remainingMs < 1 || remainingMs > MAX_REMAINING_MS) return;
    return { origin, communityId, memberId, remainingMs, credential };
}

// One trusted native owner, one verified destination and an independently
// established host-local member ID. This resumes; it cannot join or identify
// a member from the Discord account. No callbacks come from a renderer.
export function createHostSessionCoordinator({ now, exchange, operate }: Dependencies) {
    const consent = createHostConsent();
    let selected: Scope | undefined;
    let installed: { handle: ReturnType<typeof createHostSession>; last: number; deadline: number; } | undefined;

    function sample() {
        const value = now();
        if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - MAX_REMAINING_MS) {
            throw new Error("Invalid local clock");
        }
        return value;
    }

    // Local disconnect only. This does not revoke a session on the host.
    function logout() {
        consent.observe();
        installed?.handle.clear();
        installed = undefined;
        selected = undefined;
    }

    // Report every owner or destination transition, even if it is transient.
    function observe(current?: Scope) {
        if (selected && (!current || current.accountId !== selected.accountId || current.domain !== selected.domain ||
            current.origin !== selected.origin || current.communityId !== selected.communityId ||
            current.memberId !== selected.memberId)) logout();
    }

    function begin(approved: Scope) {
        // Even a same-scope replacement retires the old session before approval.
        logout();
        const { accountId, domain, origin, communityId, memberId } = approved;
        if (identifier(memberId) === "guest") throw new Error("Invalid host member");
        const scope = { accountId, domain, origin, communityId, memberId };
        const prompt = consent.begin(scope);
        selected = scope;

        function cancel() {
            if (selected === scope && !installed) logout();
        }

        async function approve(current?: Scope) {
            if (selected !== scope || installed) return false;
            observe(current);
            const complete = prompt.approve(selected);
            if (!complete) return false;
            try {
                const wallStart = Date.now();
                const started = sample();
                if (selected !== scope) return false;
                const result = await exchange(destination(scope));
                if (selected !== scope) return false;
                const grant = readGrant(result, scope);
                const received = sample();
                if (!grant || received < started) throw new Error("Invalid resume result");

                // Charge the entire round trip, rounding elapsed time up. Keep
                // both clocks: sleep or a wall-clock rollback must not add time.
                const { remainingMs, ...session } = grant;
                const usable = remainingMs - Math.ceil(received - started);
                if (usable <= 0) throw new Error("Expired resume result");
                const deadline = Math.floor(received) + usable;
                const expiresAtMs = Math.min(wallStart + remainingMs, Date.now() + usable);
                return complete(selected, () => {
                    const handle = createHostSession(scope, { ...session, expiresAtMs });
                    installed = { handle, last: received, deadline };
                });
            } catch {
                cancel();
                return false;
            }
        }
        return { approve, cancel };
    }

    function use(current?: Scope, operation: Dependencies["operate"] = operate) {
        observe(current);
        const active = installed;
        const scope = selected;
        if (!active || !scope) return false;
        try {
            const at = sample();
            if (installed !== active) return false;
            if (at < active.last || at >= active.deadline) throw new Error("Invalid session time");
            active.last = at;
            // Trusted synchronous operation only. Never forward a callback
            // result, credential, provider diagnostic or exception to a caller.
            const result = active.handle.withCredential(scope, credential => operation(destination(scope), credential));
            if (result === undefined) return true;
        } catch {
            // Fail closed below, without disturbing a superseding operation.
        }
        if (installed === active) logout();
        return false;
    }

    // The same session with its next bearer, which this client has made. The
    // current one stays until the host's answer has been checked. Returns the
    // milliseconds left, or undefined if nothing changed.
    function replace(current: Scope, result: unknown, credential: string, sent: { wall: number; monotonic: number; }) {
        observe(current);
        const active = installed;
        const scope = selected;
        if (!active || !scope || !record(result) || Object.keys(result).length !== 1 ||
            !record(result.metadata) || Object.keys(result.metadata).length !== 4) return undefined;
        const grant = readGrant({ metadata: result.metadata, credential }, scope);
        const received = sample();
        if (!grant || received < sent.monotonic) return undefined;
        const { remainingMs, ...session } = grant;
        const usable = remainingMs - Math.ceil(received - sent.monotonic);
        const expiresAtMs = Math.min(sent.wall + remainingMs, Date.now() + usable);
        if (usable <= 0 || expiresAtMs <= Date.now()) return undefined;
        installed = { handle: createHostSession(scope, { ...session, expiresAtMs }), last: received, deadline: Math.floor(received) + usable };
        active.handle.clear();
        return usable;
    }

    function left() {
        return installed ? installed.deadline - sample() : 0;
    }

    return { begin, observe, left, logout, replace, use };
}
