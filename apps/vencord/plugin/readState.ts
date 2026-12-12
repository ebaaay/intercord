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
            let active = true;
            DataStore.get<Preferences>(key).catch(() => undefined).then(stored => {
                if (!active) return;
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
                active = false;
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
