import * as DataStore from "@api/DataStore";
import { useLayoutEffect, useMemo, useState } from "@webpack/common";

import type { Channel, Message } from "./chat";

interface Preferences {
    seen: Map<string, string>;
    pinned?: Set<string>;
    muted: Set<string>;
    hideMuted: boolean;
}

interface Directory {
    domain: string;
    origin: string;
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
    let latest = new Map(channels.map(c => [c.id, c.latestMessageId]));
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

    function refreshUnread(previous?: typeof latest) {
        const next = new Set<string>();
        for (const [id, message] of latest) {
            // A live history read can be ahead of the directory. A repeated
            // advertisement is not evidence that a new message arrived.
            if (!message) continue;
            const isUnread = previous?.get(id) === message ? unread.has(id) : seen.get(id) !== message;
            if (isUnread) next.add(id);
        }
        unread = next;
    }

    function acknowledge(id: string, message: string, page?: ReadonlySet<string>) {
        if (!latest.has(id)) return false;
        // Directory and history advance independently. Opaque IDs cannot be
        // ordered: only a match or a row in the observed page proves coverage.
        const current = latest.get(id);
        const coversTail = current === undefined || current === message || page?.has(current);
        if (!coversTail && !unread.has(id)) return false;
        const cleared = coversTail && unread.delete(id);
        if (!cleared && seen.get(id) === message) return false;
        seen.set(id, message);
        return true;
    }

    const actions = {
        markRead(channelId: string, messageId: string, page?: readonly Pick<Message, "id">[]) {
            // Queue only IDs, and only for the page ending at the observed row.
            const covered = page?.at(-1)?.id === messageId ? new Set(page.map(m => m.id)) : undefined;
            change(() => {
                if (acknowledge(channelId, messageId, covered)) save?.();
            });
        },
        markAll() {
            const advertised = latest;
            change(() => {
                let changed = false;
                for (const id of unread) {
                    const message = advertised.get(id);
                    if (message && acknowledge(id, message)) changed = true;
                }
                if (changed) save?.();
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
        updateChannels(channels: Channel[]) {
            if (latest.size === channels.length && channels.every(c =>
                latest.has(c.id) && latest.get(c.id) === c.latestMessageId)) return false;
            const previous = latest;
            latest = new Map(channels.map(c => [c.id, c.latestMessageId]));
            if (!save) return false;
            refreshUnread(previous);
            return true;
        },
        subscribe(key: string, notify: () => void) {
            const stop = hydrate<Preferences>(key, stored => {
                seen = stored?.seen ?? new Map();
                pinned = stored?.pinned ?? new Set();
                muted = stored?.muted ?? new Set();
                hideMuted = stored?.hideMuted ?? false;
                refreshUnread();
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
                pending.length = 0;
            };
        },
        // Visibility may be temporary. Hide absent channels without deleting
        // the user's stored preferences if access is restored later.
        snapshot: () => ({
            ...actions, hideMuted, unread: new Set(unread),
            pinned: new Set([...pinned].filter(id => latest.has(id))),
            muted: new Set([...muted].filter(id => latest.has(id)))
        })
    };
}

export function useReadState(accountId: string, address: string, server?: Directory) {
    const key = server && `intercord:read-state:${accountId}:${server.domain}:${server.id}`;
    // Replacing a directory is not a new session. Only a scope change may
    // tear down hydration, its retry timer and queued user actions.
    const state = useMemo(() => createReadTracker([]), [address, key, server?.origin]);
    const [version, refresh] = useState(0);
    const channels = server?.channels;
    useLayoutEffect(() => {
        if (channels && state.updateChannels(channels)) refresh(v => v + 1);
    }, [state, channels]);
    useLayoutEffect(() => {
        if (key) return state.subscribe(key, () => refresh(v => v + 1));
    }, [key, state]);
    return useMemo(() => state.snapshot(), [state, version]);
}
