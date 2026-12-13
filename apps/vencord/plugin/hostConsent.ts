import { parseAddress } from "./protocol";
import { identifier, snowflake } from "./validation";

interface Scope {
    accountId: string; // Local Discord account, never a host member ID or proof.
    domain: string;
    origin: string;
    communityId: string;
}

// One guard per native owner. Begin only after verified discovery and a supported
// host capability. Report every scope change, including logout, even if the
// owner later returns to the same account and destination.
export function createHostConsent() {
    if (typeof process === "undefined" || !process.versions?.node || "window" in globalThis) {
        throw new Error("Host consent requires the native process");
    }

    let pending: ((current?: Scope) => boolean) | undefined;
    function observe(current?: Scope) {
        if (pending && !pending(current)) pending = undefined;
    }

    function begin(scope: Scope) {
        pending = undefined;
        const { accountId, domain, origin, communityId } = scope;
        snowflake(accountId);
        identifier(communityId);
        if (parseAddress(domain).domain !== domain || typeof origin !== "string" ||
            !origin.startsWith("https://") || parseAddress(origin.slice(8)).domain !== origin.slice(8)) {
            throw new Error("Invalid consent destination");
        }

        // The function identity distinguishes two prompts for identical scopes.
        const matches = (current?: Scope) => current?.accountId === accountId &&
            current.domain === domain && current.origin === origin && current.communityId === communityId;
        pending = matches;
        let approved = false;
        function cancel() {
            if (pending === matches) pending = undefined;
        }
        function approve(current?: Scope) {
            if (pending !== matches) return;
            observe(current);
            if (!pending || approved) return;
            approved = true;

            // Trusted native caller only: finish all awaits before this final
            // synchronous install. Unlike void, undefined excludes async callbacks.
            return (latest: Scope | undefined, apply: () => undefined) => {
                if (pending !== matches) return false;
                pending = undefined;
                if (!matches(latest)) return false;
                apply();
                return true;
            };
        }
        return { approve, cancel };
    }
    return { begin, observe };
}
