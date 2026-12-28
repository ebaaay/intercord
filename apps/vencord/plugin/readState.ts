import * as DataStore from "@api/DataStore";
import { useLayoutEffect, useMemo, useState } from "@webpack/common";

import type { Channel, Message } from "./chat";

const readWindow = 50;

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

// Match the last value confirmed in this visit, including older records without
// pins. Never replace unfamiliar fields or another tab's choices on a retry.
function unchanged(stored?: string | Preferences, confirmed?: string | Preferences) {
    if (stored === confirmed) return true;
    if (!stored || !confirmed || typeof stored === "string" || typeof confirmed === "string") return false;
    function sameIds(a?: Set<string>, b?: Set<string>) {
        return a === b || !!a && !!b && a.size === b.size && [...a].every(id => b.has(id));
    }
    return Object.keys(stored).every(key => ["seen", "pinned", "muted", "hideMuted"].includes(key)) &&
        stored.hideMuted === confirmed.hideMuted && sameIds(stored.pinned, confirmed.pinned) &&
        sameIds(stored.muted, confirmed.muted) && stored.seen?.size === confirmed.seen?.size &&
        [...stored.seen ?? []].every(([channel, id]) => confirmed.seen.get(channel) === id);
}

function preference<T extends string | Preferences>(key: string, loaded: (value: T | undefined) => void, unavailable?: () => void) {
    let active = true;
    let revision = 0;
    let saved = 0;
    let confirmed: T | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const conflict = Symbol();
    const stopReading = hydrate<T>(key, value => {
        confirmed = value;
        loaded(value);
    }, unavailable);

    function write(value: T) {
        if (!active) return;
        clearTimeout(timer);
        const current = ++revision;
        async function attempt(retry: number) {
            try {
                if (!retry) await DataStore.set(key, value);
                else await DataStore.update<T>(key, stored => {
                    // The comparison and write share one IndexedDB transaction.
                    // Throwing skips the put, even when the key no longer exists.
                    if (!active || current !== revision || !unchanged(stored, confirmed)) throw conflict;
                    return value;
                });
                if (current > saved) {
                    saved = current;
                    confirmed = value;
                }
            } catch (error) {
                if (error !== conflict && active && current === revision && retry < 3) {
                    timer = setTimeout(() => attempt(retry + 1), 1000 * 2 ** retry);
                }
            }
        }
        attempt(0);
    }
    return { write, stop() { active = false; stopReading(); clearTimeout(timer); } };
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
        if (ready) writer.write(id);
        else pending = id;
    }
    const writer = preference<string>(key, saved => {
        ready = true;
        show(saved);
        if (pending) choose(pending);
    }, () => show());
    return { choose, stop: writer.stop };
}

// As in Discord, a window that someone else has the focus of is not being read.
export function unattended() {
    return document.hidden || document.hasFocus?.() === false;
}

// Observe the bottom edge, not the whole message: a tall post may never fit
// in the scroller. Recheck after tab switches instead of trusting old geometry.
export function observeReadTail(tail: Element, filter: string, markRead: () => void, requireFocus = false) {
    if (filter) return;
    let observer: IntersectionObserver | undefined;
    function watch() {
        observer?.disconnect();
        observer = undefined;
        if (document.hidden || requireFocus && unattended()) return;
        observer = new IntersectionObserver((entries, source) => {
            const last = entries.at(-1);
            if (source !== observer || document.hidden || requireFocus && unattended() || !last?.isIntersecting || last.intersectionRatio < 0.5) return;
            stop();
            markRead();
        }, { threshold: 0.5 });
        observer.observe(tail);
    }
    function stop() {
        document.removeEventListener("visibilitychange", watch);
        if (requireFocus) globalThis.removeEventListener?.("focus", watch);
        observer?.disconnect();
        observer = undefined;
    }
    document.addEventListener("visibilitychange", watch);
    if (requireFocus) globalThis.addEventListener?.("focus", watch);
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
    // Keep one marker, one ID-only page and a bounded set of confirmed
    // deletions per listed channel. Only the marker enters preferences.
    const early = new Map<string, { message: string; advertised?: string; }>();
    const observed = new Map<string, { ids: ReadonlySet<string>; tail?: string; deleted?: Set<string>; }>();

    // History and preferences load independently. Replay early actions after
    // hydration so a fast history response can't overwrite saved preferences.
    function change(action: () => void) {
        if (save) action();
        else pending.push(action);
    }

    function refreshUnread(previous?: typeof latest) {
        const next = new Set<string>();
        let changed = false;
        for (const [id, message] of latest) {
            if (!message) continue;
            const page = observed.get(id);
            if (page?.deleted?.has(message)) continue;
            if (page?.ids.has(message)) {
                // A disjoint page may not have proved progress at intersection.
                // Once the directory agrees, persist its tail, not a lagging row.
                if (page.tail && !save) early.set(id, { message: page.tail, advertised: message });
                else if (page.tail && seen.get(id) !== page.tail) {
                    seen.set(id, page.tail);
                    changed = true;
                }
                continue;
            }
            if (!save || early.get(id)?.advertised === message) continue;
            // The same advertisement is not a new arrival even if a rolling
            // page has since moved past the previously acknowledged row.
            const isUnread = previous?.get(id) === message ? unread.has(id) : seen.get(id) !== message;
            if (isUnread) next.add(id);
        }
        unread = next;
        return changed;
    }

    function advance(id: string, message: string, page?: ReadonlySet<string>, advertised?: string) {
        const queued = early.get(id);
        const prior = save ? seen.get(id) : queued?.message;
        const current = latest.get(id);
        const coversTail = current === undefined || current === message || page?.has(current);
        // A confirmed early read can advance an older stored marker, but
        // never undo a saved read of an arrival after that action.
        const confirmed = advertised && (advertised === current || prior !== current);
        if (!coversTail && !confirmed && prior && !page?.has(prior)) return false;
        if (!save) {
            early.set(id, { message, advertised: coversTail ? current : queued?.advertised });
            return true;
        }
        const cleared = coversTail && unread.delete(id);
        if (!cleared && prior === message) return false;
        seen.set(id, message);
        return true;
    }

    function acknowledge(id: string, message: string, page?: ReadonlySet<string>) {
        if (!latest.has(id)) return false;
        const previous = observed.get(id);
        if (previous?.deleted?.has(message)) return false;
        if (previous?.ids.has(message)) {
            // Neither a covered earlier row nor a shorter copy of the same
            // page should discard stronger evidence from the visible tail.
            if (previous.tail !== message || !page || [...page].every(row => previous.ids.has(row))) return false;
        }
        if (latest.get(id) === message) {
            const queued = early.get(id);
            const covered = save ? !unread.has(id) : queued?.advertised === message;
            const marker = save ? seen.get(id) : queued?.message;
            if (covered && marker !== message) return false;
        }
        // The observation belongs to this channel visit, not one poll. Only
        // removal or teardown retires it and any outstanding delete callbacks.
        if (page) {
            if (previous) {
                previous.ids = page;
                previous.tail = message;
            } else observed.set(id, { ids: page, tail: message });
        }
        if (!advance(id, message, page)) return false;
        // An explicit read supersedes any earlier pending promotion, but its
        // observed rows are still known read if the directory falls behind.
        if (!page && previous) previous.tail = undefined;
        return true;
    }

    const actions = {
        markRead(channelId: string, messageId: string, page?: readonly Pick<Message, "id">[]) {
            const covered = page?.at(-1)?.id === messageId ? new Set(page.slice(-readWindow).map(m => m.id)) : undefined;
            if (acknowledge(channelId, messageId, covered)) save?.();
        },
        // Capture the ID-only window before the request. Only its successful
        // acknowledgement can establish a deletion, never an absent page row.
        beginDelete(channelId: string, messageId: string) {
            const page = observed.get(channelId);
            if (!page) return () => {};
            const before = page.ids;
            return () => {
                if (observed.get(channelId) !== page) return;
                const deleted = page.deleted ??= new Set<string>();
                if (deleted.has(messageId)) return;
                deleted.add(messageId);
                if (deleted.size > readWindow) {
                    // Preserve every removal needed to select a surviving predecessor.
                    const oldest = [...deleted].find(id => !page.ids.has(id));
                    if (oldest !== undefined) deleted.delete(oldest);
                }

                // Another delete can move the marker onto this row in flight.
                // A faster poll must share a surviving row to link its new tail.
                let replacement: string | undefined;
                if (page.tail === messageId) {
                    page.tail = [...page.ids].reverse().find(id => !deleted.has(id));
                    replacement = page.tail;
                } else if (before.has(messageId) && [...before].some(id => page.ids.has(id) && !deleted.has(id))) {
                    replacement = page.tail;
                }

                const queued = early.get(channelId);
                if (queued?.message === messageId) {
                    if (replacement) queued.message = replacement;
                    else early.delete(channelId);
                }
                if (!save) return;
                let changed = latest.get(channelId) === messageId && unread.delete(channelId);
                if (replacement && seen.get(channelId) === messageId) {
                    seen.set(channelId, replacement);
                    changed = true;
                }
                if (changed) save();
            };
        },
        markAll() {
            let changed = false;
            for (const [id, message] of latest) {
                if (message && (!save || unread.has(id)) && acknowledge(id, message)) changed = true;
            }
            if (changed) save?.();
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
            const previous = latest;
            // An in-flight directory can advertise a deleted row even after
            // a backfill. Don't let it displace a newer unread advertisement.
            function advertised({ id, latestMessageId }: Channel) {
                return latestMessageId && observed.get(id)?.deleted?.has(latestMessageId) ? previous.get(id) : latestMessageId;
            }
            if (latest.size === channels.length && channels.every(c =>
                latest.has(c.id) && latest.get(c.id) === advertised(c))) return false;
            latest = new Map(channels.map(c => [c.id, advertised(c)]));
            for (const id of previous.keys()) {
                if (latest.has(id)) continue;
                early.delete(id);
                observed.delete(id);
            }
            if (refreshUnread(previous)) save?.();
            return !!save;
        },
        subscribe(key: string | null, notify: () => void) {
            // A member visit must not link private channel or message IDs to
            // the local Discord account, or inherit a public guest's markers.
            const writer = key ? preference<Preferences>(key, loaded) : undefined;
            if (!writer) loaded();
            function loaded(stored?: Preferences) {
                // Neither hydration nor subsequent edits may mutate a confirmed snapshot.
                seen = new Map(stored?.seen);
                pinned = new Set(stored?.pinned);
                muted = new Set(stored?.muted);
                hideMuted = stored?.hideMuted ?? false;
                save = () => {
                    writer?.write({ seen: new Map(seen), pinned: new Set(pinned), muted: new Set(muted), hideMuted });
                    notify();
                };
                let changed = false;
                for (const [id, { message, advertised }] of early) {
                    const page = observed.get(id);
                    if (advance(id, message, page?.tail === message ? page.ids : undefined, advertised)) changed = true;
                }
                if (refreshUnread() || changed) save();
                early.clear();
                for (const action of pending.splice(0)) action();
                notify();
            }
            return () => {
                writer?.stop();
                save = undefined;
                pending.length = 0;
                early.clear();
                observed.clear();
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

export function useReadState(accountId: string | null, address: string, server?: Directory) {
    const key = server && (accountId === null ? null : `intercord:read-state:${accountId}:${server.domain}:${server.id}`);
    // Replacing a directory is not a new session. Only a scope change may
    // tear down hydration, its retry timer and queued user actions.
    const state = useMemo(() => createReadTracker([]), [address, key, server?.origin]);
    const [version, refresh] = useState(0);
    const channels = server?.channels;
    useLayoutEffect(() => {
        if (channels && state.updateChannels(channels)) refresh(v => v + 1);
    }, [state, channels]);
    useLayoutEffect(() => {
        if (key !== undefined) return state.subscribe(key, () => refresh(v => v + 1));
    }, [key, state]);
    return useMemo(() => state.snapshot(), [state, version]);
}
