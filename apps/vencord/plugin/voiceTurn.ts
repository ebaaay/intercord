// The TURN addresses that the page may use. Chromium opens those connections by
// itself, so the main process looks each name up first, with the same rule as
// for its own connections, and hands on the addresses it checked.
import { isIPv4, type LookupFunction } from "node:net";

const LOOKUP_MS = 3000;
/** The system looks up only a few names at a time, and the whole app shares them. */
const MAX_LOOKUPS = 4;
const pending = new Map<string, Promise<string[]>>();

/** The first address of each family, or none if the name has no answer that counts. */
function find(lookup: LookupFunction, host: string) {
    const running = pending.get(host);
    if (running) return running;
    if (pending.size >= MAX_LOOKUPS) return Promise.resolve([]);
    const answer = new Promise<string[]>(resolve => {
        lookup(host, { all: true }, (error, found) => {
            if (error || !Array.isArray(found)) return resolve([]);
            resolve([4, 6].flatMap(wanted => found.find(({ family }) => family === wanted)?.address ?? []));
        });
    });
    pending.set(host, answer);
    void answer.then(() => pending.delete(host));
    return answer;
}

function soon(answer: Promise<string[]>) {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([answer, new Promise<string[]>(resolve => { timer = setTimeout(resolve, LOOKUP_MS, []); })])
        .finally(() => clearTimeout(timer));
}

/** For one call. Gets the URLs of a valid `ready` and resolves with those that are left, perhaps none. */
export function createTurnCheck(lookup: LookupFunction) {
    // A call that runs must not end because one lookup fails.
    let known = new Map<string, string[]>();
    return async (urls: string[]) => {
        const parts = urls.map(url => {
            const [scheme, host] = url.split(":");
            return { url, scheme, host, rest: url.slice(scheme.length + 1 + host.length) };
        });
        const hosts = [...new Set(parts.map(({ host }) => host))];
        const found = new Map(await Promise.all(hosts.map(async host => [host, await soon(find(lookup, host))] as const)));
        known = new Map(hosts.map(host => [host, found.get(host)!.length ? found.get(host)! : known.get(host) ?? []]));
        return [...new Set(parts.flatMap(({ url, scheme, host, rest }) => {
            // The certificate is for the name, so Chromium needs it.
            if (scheme === "turns") return found.get(host)!.length ? [url] : [];
            return known.get(host)!.map(address => `turn:${isIPv4(address) ? address : `[${address}]`}${rest}`);
        }))];
    };
}

export type TurnCheck = ReturnType<typeof createTurnCheck>;
