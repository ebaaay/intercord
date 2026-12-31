// SPDX-License-Identifier: GPL-3.0-or-later
import { iconHash, type parseCommunityIcon } from "./protocol";

export const MAX_ICON_BYTES = 1_100_000;
export interface IconImage { type: "image/png" | "image/jpeg"; data: string; }
export interface IconCommunity {
    origin: string;
    id: string;
    communityIcon?: ReturnType<typeof parseCommunityIcon>;
}
interface IconTarget { origin: string; id: string; hash: string | null; }
interface StoredIcon extends IconTarget, IconImage { hash: string; }
interface Entry {
    target?: IconTarget;
    image?: StoredIcon;
    src?: string;
    tries: number;
    failedAt?: number;
    timer?: ReturnType<typeof setTimeout>;
}
interface Store {
    get(key: string): Promise<StoredIcon | undefined>;
    set(key: string, image: StoredIcon): Promise<void>;
    del(key: string): Promise<void>;
    keys(): Promise<unknown[]>;
}

const prefix = "intercord:community-icon:";
const cacheKey = (account: string, address: string) => prefix + account + ":" + address;
const sameCommunity = (a: Pick<IconTarget, "origin" | "id">, b: Pick<IconTarget, "origin" | "id">) => a.origin === b.origin && a.id === b.id;
const same = (a: IconTarget | undefined, b: IconTarget) => !!a && sameCommunity(a, b) && a.hash === b.hash;

// After a failed load. Each wait is up to twice as long, at random.
const retryDelays = [5_000, 30_000, 120_000];
// Opening the community again, or a new directory, asks at most this often.
const RETRY_PAUSE_MS = 30_000;
const SPREAD_MS = 4_000;

function imageSource(image: StoredIcon | undefined) {
    if (image && iconHash(image.hash) && (image.type === "image/png" || image.type === "image/jpeg") &&
        typeof image.data === "string" && image.data.length <= Math.ceil(MAX_ICON_BYTES / 3) * 4 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) return `data:${image.type};base64,${image.data}`;
}

export function createIconCache(
    store: Store,
    // "missing" means that the host answered and no longer has this picture.
    fetchIcon: (address: string, origin: string, id: string, hash: string) => Promise<IconImage | "missing" | undefined>,
    readCommunity: (address: string) => Promise<IconCommunity>
) {
    const entries = new Map<string, Entry>();
    const listeners = new Set<() => void>();
    const changed = () => listeners.forEach(listener => listener());
    let tail = Promise.resolve();
    // The picture that this member waits for, after their own change or a conflict.
    let wanted: string | undefined;
    function queue(job: () => Promise<void>) {
        tail = tail.then(job).catch(() => {});
        return tail;
    }

    async function load(key: string, address: string, entry: Entry) {
        const current = () => entries.get(key) === entry;
        const fetch = ({ origin, id, hash }: IconTarget) => fetchIcon(address, origin, id, hash!).catch(() => undefined);
        if (!current() || !entry.target?.hash) return;
        clearTimeout(entry.timer);
        entry.failedAt = undefined;
        let image = await fetch(entry.target);
        if (image === "missing" && current()) {
            // The picture changed since the metadata was read.
            const now = await readCommunity(address).catch(() => undefined);
            if (!current()) return;
            const hash = now?.communityIcon?.hash ?? null;
            if (now && sameCommunity(now, entry.target) && hash !== entry.target.hash) {
                entry.target = { ...entry.target, hash };
                if (!hash) {
                    entry.image = entry.src = undefined;
                    changed();
                    return store.del(key);
                }
                image = await fetch(entry.target);
            }
        }
        if (!current()) return;
        const saved = image && image !== "missing" ? { ...image, ...entry.target, hash: entry.target.hash! } : undefined;
        const src = imageSource(saved);
        if (saved && src) {
            Object.assign(entry, { image: saved, src });
            changed();
            return store.set(key, saved);
        }
        entry.failedAt = Date.now();
        const delay = retryDelays[entry.tries++];
        // Clients that failed together do not return together.
        if (delay) entry.timer = setTimeout(() => { void queue(() => load(key, address, entry)); }, delay * (1 + Math.random()));
    }

    // `again` is false for a directory that has not changed. It can name another
    // picture than the one here, but is no reason to try a failed load once more.
    function update(account: string, address: string, server?: IconCommunity, again = true) {
        if (!account || !address) return;
        const key = cacheKey(account, address);
        const target = server && { origin: server.origin, id: server.id, hash: server.communityIcon?.hash ?? null };
        const previous = entries.get(key);
        if (previous && (!target || same(previous.target, target))) {
            if (!target || !again || previous.failedAt === undefined || Date.now() - previous.failedAt < RETRY_PAUSE_MS) return;
            previous.failedAt = undefined;
            return queue(() => load(key, address, previous));
        }
        clearTimeout(previous?.timer);
        // The old picture stays until the new one is there, but never for another community.
        const keep = target?.hash && previous?.image && sameCommunity(previous.image, target);
        const entry: Entry = { target, tries: 0, ...keep && { image: previous.image, src: previous.src } };
        entries.set(key, entry);
        changed();
        // An open view heard of this change together with every other client.
        const notified = target && previous?.target && sameCommunity(previous.target, target);
        return queue(async () => {
            if (entries.get(key) !== entry) return;
            if (!entry.image) {
                const stored = await store.get(key).catch(() => undefined);
                if (entries.get(key) !== entry) return;
                const src = imageSource(stored);
                if (stored && src && (!target || target.hash && sameCommunity(stored, target))) {
                    Object.assign(entry, { image: stored, src });
                    changed();
                } else if (stored) await store.del(key).catch(() => {});
            }
            if (entries.get(key) !== entry || !target?.hash || entry.image?.hash === target.hash) return;
            if (!notified || target.hash === wanted) return load(key, address, entry);
            entry.timer = setTimeout(() => { void queue(() => load(key, address, entry)); }, Math.random() * SPREAD_MS);
        });
    }

    return {
        update,
        source(account: string, address: string, host?: Pick<IconTarget, "origin" | "id">) {
            const entry = entries.get(cacheKey(account, address));
            if (!host || entry?.image && sameCommunity(entry.image, host)) return entry?.src;
        },
        loaded: (account: string, address: string) => entries.get(cacheKey(account, address))?.image?.hash,
        // Without the random wait that spreads the load of a change.
        loadNow(hash: string) {
            wanted = hash;
            for (const [key, entry] of entries) if (entry.timer && entry.target?.hash === hash && entry.image?.hash !== hash) {
                clearTimeout(entry.timer);
                void queue(async () => {
                    if (entry.image?.hash !== hash) await load(key, key.slice(key.indexOf(":", prefix.length) + 1), entry);
                });
            }
        },
        // Ends every try and wait for other accounts, or for all of them. What is
        // stored stays, and opening the community starts again from it.
        keepOnly(account?: string) {
            for (const [key, entry] of entries) if (entry.target && (account === undefined || !key.startsWith(prefix + account + ":"))) {
                clearTimeout(entry.timer);
                entries.delete(key);
            }
            changed();
        },
        forget(address: string, account?: string) {
            const matches = (key: unknown): key is string => typeof key === "string" &&
                (account === undefined ? key.startsWith(prefix) && key.endsWith(":" + address) : key === cacheKey(account, address));
            for (const [key, entry] of entries) if (matches(key)) {
                clearTimeout(entry.timer);
                entries.delete(key);
            }
            changed();
            return queue(async () => {
                if (account !== undefined) await store.del(cacheKey(account, address));
                else for (const key of await store.keys()) if (matches(key)) await store.del(key);
            });
        },
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        }
    };
}
