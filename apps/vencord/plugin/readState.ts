import * as DataStore from "@api/DataStore";
import { useEffect, useMemo, useState } from "@webpack/common";

import type { Channel } from "./chat";

interface Preferences {
    seen: Map<string, string>;
    pinned?: Set<string>;
    muted: Set<string>;
    hideMuted: boolean;
}

interface Directory {
    domain: string;
    id: string;
    channels: Channel[];
}

// A rejected read is not an empty store. Keep writes queued until a successful
// read (including a genuinely missing key), and stop retrying when we leave.
function hydrate<T>(key: string, loaded: (value: T | undefined) => void, unavailable?: () => void) {
    let active = true;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
        let value: T | undefined;
        try {
            value = await DataStore.get<T>(key);
        } catch {
            if (!active) return;
            unavailable?.();
            timer = setTimeout(read, delay);
            delay = Math.min(delay * 2, 30_000);
            return;
        }
        if (active) loaded(value);
    }
    read();
    return () => {
        active = false;
        clearTimeout(timer);
    };
}

// Open a usable fallback on failure. A late read must neither navigate away
// from it nor persist it as a choice. Only an explicit selection can do that.
export function trackLastChannel(key: string, open: (id?: string) => void) {
    let opened = false;
    let ready = false;
    let pending: string | undefined;
    function show(id?: string) {
        if (opened) return;
        opened = true;
        open(id);
    }
    function choose(id: string) {
        if (ready) DataStore.set(key, id).catch(() => {});
        else pending = id;
    }
    const stop = hydrate<string>(key, saved => {
        ready = true;
        show(saved);
        if (pending) choose(pending);
    }, () => show());
    return { choose, stop };
}

// Observe the bottom edge, not the whole message: a tall post may never fit
// in the scroller. Recheck after tab switches instead of trusting old geometry.
export function observeReadTail(tail: Element, filter: string, markRead: () => void) {
    if (filter) return;
    let observer: IntersectionObserver | undefined;
    function watch() {
        observer?.disconnect();
        observer = undefined;
        if (document.hidden) return;
        observer = new IntersectionObserver((entries, source) => {
            const last = entries.at(-1);
            if (source !== observer || document.hidden || !last?.isIntersecting || last.intersectionRatio < 0.5) return;
            stop();
            markRead();
        }, { threshold: 0.5 });
        observer.observe(tail);
    }
    function stop() {
        document.removeEventListener("visibilitychange", watch);
        observer?.disconnect();
        observer = undefined;
    }
    document.addEventListener("visibilitychange", watch);
    watch();
    return stop;
}

export function createReadTracker(channels: Channel[]) {
    const latest = new Map(channels.map(c => [c.id, c.latestMessageId]));
    let seen = new Map<string, string>();
    let pinned = new Set<string>();
    let muted = new Set<string>();
    let hideMuted = false;
    let unread = new Set<string>();
    let save: (() => void) | undefined;
    const pending: (() => void)[] = [];

    // History and preferences load independently. Replay early actions after
    // hydration so a fast history response can't overwrite saved preferences.
    function change(action: () => void) {
        if (save) action();
        else pending.push(action);
    }

    const actions = {
        markRead(channelId: string, messageId: string) {
            change(() => {
                if (!latest.has(channelId) || (seen.get(channelId) === messageId && !unread.has(channelId))) return;
                // A poll may already have advanced beyond the opening directory.
                latest.set(channelId, messageId);
                seen.set(channelId, messageId);
                unread.delete(channelId);
                save?.();
            });
        },
        markAll() {
            change(() => {
                if (!unread.size) return;
                for (const id of unread) seen.set(id, latest.get(id)!);
                unread.clear();
                save?.();
            });
        },
        togglePin(channelId: string) {
            change(() => {
                if (!latest.has(channelId)) return;
                if (!pinned.delete(channelId)) pinned.add(channelId);
                save?.();
            });
        },
        toggleMute(channelId: string) {
            change(() => {
                if (!latest.has(channelId)) return;
                if (!muted.delete(channelId)) muted.add(channelId);
                save?.();
            });
        },
        toggleHide() {
            change(() => {
                hideMuted = !hideMuted;
                save?.();
            });
        }
    };

    return {
        subscribe(key: string, notify: () => void) {
            const stop = hydrate<Preferences>(key, stored => {
                seen = stored?.seen ?? new Map();
                pinned = stored?.pinned ?? new Set();
                muted = stored?.muted ?? new Set();
                hideMuted = stored?.hideMuted ?? false;
                unread = new Set();
                for (const [id, message] of latest) {
                    if (message && seen.get(id) !== message) unread.add(id);
                }
                save = () => {
                    DataStore.set(key, { seen, pinned, muted, hideMuted }).catch(() => {});
                    notify();
                };
                for (const action of pending.splice(0)) action();
                notify();
            });
            return () => {
                stop();
                save = undefined;
            };
        },
        snapshot: () => ({ ...actions, pinned: new Set(pinned), unread: new Set(unread), muted: new Set(muted), hideMuted })
    };
}

export function useReadState(accountId: string, address: string, server?: Directory) {
    const key = server && `intercord:read-state:${accountId}:${server.domain}:${server.id}`;
    const state = useMemo(() => createReadTracker(server?.channels ?? []), [address, key, server?.channels]);
    const [version, refresh] = useState(0);
    useEffect(() => {
        if (key) return state.subscribe(key, () => refresh(v => v + 1));
    }, [key, state]);
    return useMemo(() => state.snapshot(), [state, version]);
}
