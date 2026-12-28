import type { Channel, Message } from "./chat";
import { type HostReads, MAX_MARKS, messageNumber, type ReadMark } from "./membershipReadState";

export interface ReadsHost {
    load(): Promise<HostReads>;
    save(revision: number, marks: ReadMark[]): Promise<HostReads | "refused">;
}

export type ReadLifetime = Pick<ReturnType<typeof createHostReads>, "finish" | "stop">;

type Pending = { number: bigint; unread: boolean; revision: number; };

// Everybody who watches a channel sees a new message at the same moment, and a
// host cannot take all their marks at once. So each wait has a random part.
const FIRST_MS = 1000;
const SPREAD_MS = 5000;
const GAP_MS = 5000;
const RETRY_MS = 15_000;
const FINISH_MS = 5000;
const about = (ms: number, extra = ms) => ms + Math.random() * extra;

// What the host says this member has read, plus the marks it has not heard of
// yet. Nothing is kept on this computer: a stored copy would link the channels
// of a private community to the local Discord account.
export function createHostReads(host: ReadsHost, notify: () => void) {
    let revision = 0;
    let loaded = false;
    let phase: "open" | "finishing" | "stopped" = "open";
    let saved = new Map<string, bigint>();
    let latest = new Map<string, bigint>();
    const pending = new Map<string, Pending>();
    // Channels that were marked as unread. Seeing the newest message no longer
    // marks them as read, until the member opens the channel again.
    const held = new Set<string>();
    // Where "new messages" starts in the open channel. It stays while the
    // member reads on. `fresh` waits for the first look at the newest message.
    let line: { channel: string; after?: bigint; fresh: boolean; } | undefined;

    let loading = false;
    let loadAgain = false;
    let sending: Promise<boolean> | undefined;
    let finishing: Promise<void> | undefined;
    let finishWait: (() => void) | undefined;
    let nextGap = 0;
    let due = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;

    function position(channel: string) {
        const at = saved.get(channel);
        const mark = pending.get(channel);
        if (!mark) return at;
        if (mark.unread) return mark.number - 1n;
        return at !== undefined && at > mark.number ? at : mark.number;
    }

    function unread(channel: string) {
        const newest = latest.get(channel);
        return loaded && newest !== undefined && newest > (position(channel) ?? 0n);
    }

    function moveLine(channel: string) {
        if (line?.channel === channel) line = { channel, after: position(channel), fresh: false };
    }

    function adopt(next: HostReads) {
        // A slow answer from before the last change.
        if (loaded && next.revision < revision) return;
        const before = new Map([...saved.keys()].map(channel => [channel, position(channel)]));
        const first = !loaded;
        revision = next.revision;
        saved = new Map(next.positions.map(({ channel, message }) => [channel, messageNumber(message) ?? 0n]));
        loaded = true;
        if (first) {
            // The line shows where the member stopped, before this visit's marks.
            if (line?.fresh) {
                const after = saved.get(line.channel);
                const seen = pending.get(line.channel);
                line.after = seen && after !== undefined && seen.number <= after ? undefined : after;
                if (seen) line.fresh = false;
            }
            // Whatever the member read before this answer, they read just now,
            // after any "mark unread" on another device.
            for (const [channel, mark] of pending) {
                if (mark.number <= (saved.get(channel) ?? 0n)) pending.delete(channel);
                else mark.revision = revision;
            }
            // The first visit to this host, or to one that has just begun to
            // keep read state. As in Discord, what was there before is not new.
            if (revision === 0 && !next.positions.length) {
                for (const [channel, number] of latest) {
                    if (!pending.has(channel)) pending.set(channel, { number, unread: false, revision });
                }
            }
            return;
        }
        // Another device marked this channel as unread. Leave it that way, also
        // when it is open here. If another device read on, follow that.
        for (const [channel, old] of before) {
            const now = position(channel);
            if (old === undefined || now === undefined || now === old) continue;
            if (now > old) {
                held.delete(channel);
                continue;
            }
            held.add(channel);
            moveLine(channel);
        }
    }

    async function load() {
        if (phase !== "open") return;
        if (loading) {
            loadAgain = true;
            return;
        }
        clearTimeout(loadTimer);
        loading = true;
        loadAgain = false;
        try {
            const next = await host.load();
            if (phase !== "open") return;
            adopt(next);
            schedule(about(FIRST_MS, SPREAD_MS));
            notify();
        } catch {
            if (phase === "open" && !loaded) loadTimer = setTimeout(load, about(RETRY_MS));
        } finally {
            loading = false;
        }
        if (loadAgain) void load();
    }

    // A mark that may wait never moves the time that is already set.
    function schedule(delay: number, urgent = false) {
        if (phase !== "open" || !pending.size || timer !== undefined && !urgent) return;
        const at = Date.now() + delay;
        if (timer !== undefined && at >= due) return;
        clearTimeout(timer);
        due = at;
        timer = setTimeout(send, delay);
    }

    // Marks made at one revision go together, because the host compares it with
    // the time of a later "mark unread" on another device.
    function batch() {
        const base = Math.min(...[...pending.values()].map(mark => mark.revision));
        const entries = [...pending].filter(([, mark]) => mark.revision === base).slice(0, MAX_MARKS);
        const marks = entries.map(([channel, { number, unread }]) => ({ channel, message: "msg-" + number, unread }));
        return { base, entries, marks };
    }

    async function sendBatch() {
        const { base, entries, marks } = batch();
        try {
            const next = await host.save(base, marks);
            if (phase === "stopped") return false;
            const wanted = entries.map(([channel]) => [channel, position(channel)] as const);
            for (const [channel, mark] of entries) {
                const now = pending.get(channel);
                if (now === mark) pending.delete(channel);
                // The member changed their mind meanwhile. That came after this one.
                else if (now && next !== "refused") now.revision = Math.max(now.revision, next.revision);
            }
            if (next === "refused") void load();
            else {
                adopt(next);
                // The host knew better, for example because another device marked
                // the channel as unread after the member had read it here.
                for (const [channel, old] of wanted) {
                    if (old !== undefined && (position(channel) ?? 0n) < old) held.add(channel);
                }
            }
            return true;
        } catch {
            return false;
        }
    }

    async function send() {
        timer = undefined;
        if (phase !== "open" || !loaded || sending || !pending.size) return;
        nextGap = Date.now() + about(GAP_MS);
        const sent = await (sending = sendBatch());
        sending = undefined;
        if (phase !== "open") return;
        if (!sent) nextGap = Date.now() + about(RETRY_MS);
        schedule(Math.max(nextGap - Date.now(), 0));
        notify();
    }

    function stop() {
        phase = "stopped";
        clearTimeout(timer);
        clearTimeout(loadTimer);
        pending.clear();
        finishWait?.();
    }

    function finish() {
        if (finishing) return finishing;
        if (phase !== "open") return Promise.resolve();
        phase = "finishing";
        clearTimeout(timer);
        clearTimeout(loadTimer);
        const done = new Promise<void>(resolve => { finishWait = resolve; });
        const deadline = setTimeout(stop, FINISH_MS);
        async function flush() {
            // Use the acknowledged revision for a newer mark on the same
            // channel. If the save rejects, its result is unknown, so keep
            // the original revision and let the host reject a stale mark.
            await sending;
            while (phase === "finishing" && loaded && pending.size) {
                if (!await sendBatch()) break;
            }
        }
        finishing = Promise.race([flush(), done]).finally(() => {
            clearTimeout(deadline);
            finishWait = undefined;
            stop();
        });
        return finishing;
    }

    function mark(channel: string, number: bigint, unread: boolean, delay: number) {
        if (!unread && number <= (position(channel) ?? 0n)) return false;
        pending.set(channel, { number, unread, revision });
        schedule(delay, !delay);
        return true;
    }

    // Reading a busy channel sends one request every few seconds.
    const reading = () => Math.max(about(FIRST_MS, SPREAD_MS), nextGap - Date.now());

    const actions = {
        // With a page, the newest message came into view. Without one, the
        // member chose "Mark As Read".
        markRead(channel: string, message: string, page?: readonly Pick<Message, "id">[]) {
            const number = messageNumber(message);
            if (phase !== "open" || number === undefined) return;
            if (page && line?.channel === channel && line.fresh && loaded) {
                line = line.after !== undefined && number > line.after ? { ...line, fresh: false } : undefined;
            }
            if (page && held.has(channel)) return;
            held.delete(channel);
            if (!page && line?.channel === channel) line = undefined;
            if (mark(channel, number, false, page ? reading() : 0) || !page) notify();
        },
        markAll() {
            if (phase !== "open") return;
            let changed = false;
            for (const [channel, number] of latest) {
                if (!unread(channel)) continue;
                held.delete(channel);
                changed = mark(channel, number, false, 0) || changed;
            }
            line = undefined;
            if (changed) notify();
        },
        markUnread(channel: string) {
            const number = latest.get(channel);
            if (phase !== "open" || !loaded || number === undefined || unread(channel)) return;
            held.add(channel);
            mark(channel, number, true, 0);
            moveLine(channel);
            notify();
        },
        opened(channel: string) {
            held.delete(channel);
            line = { channel, after: loaded ? position(channel) : undefined, fresh: true };
            notify();
        },
        // A message came while the window was hidden.
        arrived(channel: string, message: string) {
            const number = messageNumber(message), at = position(channel);
            if (!loaded || number === undefined || at === undefined || number <= at || line?.channel !== channel) return;
            if (line.after === at) return;
            line = { channel, after: at, fresh: false };
            notify();
        },
        // Deleted messages keep their number, so positions stay right.
        beginDelete: () => () => {},
        reload: load
    };

    return {
        start: load,
        updateChannels(channels: readonly Channel[]) {
            const next = new Map<string, bigint>();
            for (const { id, latestMessageId } of channels) {
                const number = messageNumber(latestMessageId);
                if (number !== undefined) next.set(id, number);
            }
            latest = next;
        },
        finish,
        stop,
        snapshot: () => ({
            ...actions, loaded, unread: new Set([...latest.keys()].filter(unread)),
            newAfter: line?.after === undefined ? undefined : { channel: line.channel, number: line.after }
        })
    };
}
