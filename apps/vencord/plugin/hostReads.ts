import type { Channel, Message } from "./chat";
import { type HostReads, MAX_MARKS, messageNumber, READ_FLUSH_MS, type ReadLoad, type ReadMark, type ReadSave } from "./membershipReadState";

export interface ReadsHost {
    // With `mentions`, the host may add how many unread messages mention the member.
    load(mentions?: boolean): Promise<ReadLoad>;
    save(revision: number, marks: ReadMark[], mentions?: boolean): Promise<ReadSave>;
}

export type ReadLifetime = Pick<ReturnType<typeof createHostReads>, "finish" | "stop">;

type Pending = { number: bigint; unread: boolean; revision: number; };

// Everybody who watches a channel sees a new message at the same moment, and a
// host cannot take all their marks at once. So each wait has a random part.
const FIRST_MS = 1000;
const SPREAD_MS = 5000;
const GAP_MS = 5000;
const RETRY_MS = 15_000;
const about = (ms: number, extra = ms) => ms + Math.random() * extra;

// What the host says this member has read, plus the marks it has not heard of
// yet. Nothing is kept on this computer: a stored copy would link the channels
// of a private community to the local Discord account.
// A mark keeps the revision at which it was made, so that the host can ignore one
// from before a "mark unread" on another device. In doubt a channel is unread.
// `behind` says that another device may know a message newer than `latest`. Until
// the directory is read again, marking it as unread there would not show here.
export function createHostReads(host: ReadsHost, notify: () => void, behind = () => {}, numbered = () => false) {
    let revision = 0;
    let loaded = false;
    let phase: "open" | "finishing" | "stopped" = "open";
    let saved = new Map<string, bigint>();
    let latest = new Map<string, bigint>();
    let listed = new Set<string>();
    // How many messages after a position mention the member. It may be too small,
    // never too large: once the member has read past that position, it is gone.
    let counts = new Map<string, { count: number; after: bigint; }>();
    const pending = new Map<string, Pending>();
    // Channels that were marked as unread. Seeing the newest message no longer
    // marks them as read, until the member opens the channel again.
    const held = new Set<string>();
    // Where "new messages" starts in the open channel. It stays while the
    // member reads on. `fresh` waits for the first look at the newest message.
    let line: { channel: string; after?: bigint; fresh: boolean; } | undefined;

    let loading: Promise<void> | undefined;
    let loadAgain = false;
    let sending: Promise<boolean> | undefined;
    let finishing: Promise<void> | undefined;
    let finishWait: (() => void) | undefined;
    let nextGap = 0;
    let retryAt = 0;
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

    function mentions(channel: string) {
        const known = counts.get(channel);
        return known && unread(channel) && (position(channel) ?? 0n) <= known.after ? known.count : 0;
    }

    function moveLine(channel: string) {
        if (line?.channel === channel) line = { channel, after: position(channel), fresh: false };
    }

    // `sent` has the positions that this device has just saved itself.
    function adopt(next: HostReads, sent?: ReadonlyMap<string, bigint | undefined>) {
        // A slow answer from before the last change.
        if (loaded && next.revision < revision) return;
        const before = new Map([...saved.keys()].map(channel => [channel, position(channel)]));
        const first = !loaded, earlier = saved;
        // Two changes at once can be a message read and marked as unread again.
        let missed = !first && next.revision > revision + 1;
        revision = next.revision;
        saved = new Map(next.positions.map(({ channel, message }) => [channel, messageNumber(message) ?? 0n]));
        loaded = true;
        // An answer without numbers says nothing about them, unless the host has none any more.
        if (!numbered()) counts.clear();
        if (numbered() && next.positions.some(entry => entry.mentions !== undefined)) {
            counts = new Map(next.positions.map(({ channel, message, mentions: count = 0 }) => [channel, { count, after: messageNumber(message) ?? 0n }]));
        }
        if (first) {
            // The line shows where the member stopped, before this visit's marks.
            if (line?.fresh) line.after = saved.get(line.channel);
            // The open channel is read again, now that its state is known. Other
            // marks go out as they are, and the host decides.
            if (phase === "open" && line) pending.delete(line.channel);
            for (const [channel, mark] of pending) {
                if (mark.number <= (saved.get(channel) ?? 0n)) pending.delete(channel);
            }
            // The first visit to this host, or to one that has just begun to
            // keep read state. As in Discord, what was there before is not new.
            if (revision === 0 && !next.positions.length) {
                for (const [channel, number] of latest) {
                    if (!pending.has(channel)) pending.set(channel, { number, unread: false, revision });
                }
            }
        }
        // Without a mark of this device, only another one's "mark unread" moves a position back.
        if (!sent) for (const [channel, mark] of pending) {
            if (!mark.unread && (saved.get(channel) ?? 0n) < (earlier.get(channel) ?? 0n)) pending.delete(channel);
        }
        // Another device marked this channel as unread. Leave it that way, also
        // when it is open here. If another device read on, follow that.
        missed ||= [...saved.keys()].some(channel => {
            const now = position(channel), newest = latest.get(channel);
            return now !== undefined && newest !== undefined && now > newest &&
                now > (sent?.get(channel) ?? before.get(channel) ?? 0n);
        });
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
        if (missed) behind();
    }

    // Rounded up, because setTimeout drops the fraction of a millisecond.
    function loadLater() {
        clearTimeout(loadTimer);
        loadTimer = setTimeout(load, Math.ceil(retryAt - performance.now()));
    }

    function load() {
        if (phase !== "open") return;
        if (performance.now() < retryAt) {
            if (!loaded) loadLater();
            return;
        }
        if (loading) {
            loadAgain = true;
            return;
        }
        clearTimeout(loadTimer);
        loadAgain = false;
        const task = loading = fetchReads().finally(() => {
            loading = undefined;
            if (loadAgain) void load();
        });
        return task;
    }

    function backoff(wait: number) {
        retryAt = Math.max(retryAt, performance.now() + Math.max(wait, about(RETRY_MS)));
    }

    async function fetchReads() {
        try {
            const next = await (numbered() ? host.load(true) : host.load());
            if (phase === "stopped") return;
            if ("retryAfterMs" in next) {
                backoff(next.retryAfterMs);
                if (phase === "open" && !loaded) loadLater();
                return;
            }
            adopt(next);
            if (phase === "open") {
                schedule(about(FIRST_MS, SPREAD_MS));
                notify();
            }
        } catch {
            if (phase === "open" && !loaded) loadTimer = setTimeout(load, about(RETRY_MS));
        }
    }

    // A mark that may wait never moves the time that is already set.
    function schedule(delay: number, urgent = false) {
        if (phase !== "open" || !pending.size || timer !== undefined && !urgent) return;
        delay = Math.max(delay, retryAt - performance.now());
        const at = performance.now() + delay;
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
        const { base, entries, marks } = batch(), known = revision;
        try {
            const next = await (numbered() ? host.save(base, marks, true) : host.save(base, marks));
            if (phase === "stopped") return false;
            if (next !== "refused" && "retryAfterMs" in next) {
                backoff(next.retryAfterMs);
                return false;
            }
            const wanted = new Map(entries.map(([channel]) => [channel, position(channel)]));
            for (const [channel, mark] of entries) {
                if (pending.get(channel) === mark) pending.delete(channel);
            }
            if (next === "refused") void load();
            else {
                adopt(next, wanted);
                for (const [channel, mark] of entries) {
                    const now = pending.get(channel);
                    if (!now) continue;
                    // The member did something else meanwhile. That comes after this mark,
                    // but not after what another device did. A read needs to be sure of it.
                    // Otherwise it keeps its revision, and the host decides.
                    const ours = saved.get(channel) === mark.number - (mark.unread ? 1n : 0n);
                    if (ours && now.unread !== mark.unread && (now.unread || next.revision <= known + 1)) now.revision = next.revision;
                }
                // The host knew better, for example because another device marked
                // the channel as unread after the member had read it here.
                for (const [channel, old] of wanted) {
                    if (old === undefined || (position(channel) ?? 0n) >= old) continue;
                    held.add(channel);
                    moveLine(channel);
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
        if (performance.now() < retryAt) {
            schedule(0);
            return;
        }
        nextGap = performance.now() + about(GAP_MS);
        const sent = await (sending = sendBatch());
        sending = undefined;
        if (phase !== "open") return;
        if (!sent && performance.now() >= retryAt) retryAt = performance.now() + about(RETRY_MS);
        schedule(Math.max(nextGap - performance.now(), 0));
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
        const end = performance.now() + READ_FLUSH_MS;
        const deadline = setTimeout(stop, READ_FLUSH_MS);
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        async function flush() {
            if (!loaded && pending.size) await loading;
            // Use the acknowledged revision for a newer mark on the same
            // channel. If the save rejects, its result is unknown, so keep
            // the original revision and let the host reject a stale mark.
            await sending;
            while (phase === "finishing" && loaded && pending.size) {
                const delay = retryAt - performance.now();
                if (delay > 0) {
                    if (retryAt >= end) break;
                    await Promise.race([done, new Promise<void>(resolve => { retryTimer = setTimeout(resolve, delay); })]);
                    if (phase !== "finishing") break;
                }
                if (!await sendBatch()) break;
            }
        }
        finishing = Promise.race([flush(), done]).finally(() => {
            clearTimeout(deadline);
            clearTimeout(retryTimer);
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
    const reading = () => Math.max(about(FIRST_MS, SPREAD_MS), nextGap - performance.now());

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
            const known = latest.get(channel), at = position(channel);
            const number = known !== undefined && at !== undefined && at > known ? at : known;
            if (phase !== "open" || !loaded || number === undefined || unread(channel)) return;
            // The transcript can be ahead of the directory. The next directory
            // decides again, because the message may have been deleted by then.
            latest.set(channel, number);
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
        // A page of the channel shows these unread messages that mention the member.
        mentioned(channel: string, messages: readonly bigint[]) {
            const after = position(channel) ?? 0n, count = Math.min(messages.filter(number => number > after).length, 100);
            if (phase !== "open" || !loaded || count <= mentions(channel)) return;
            counts.set(channel, { count, after });
            notify();
        },
        isRead: (channel: string, number: bigint) => !listed.has(channel) || loaded && number <= (position(channel) ?? 0n),
        // Deleted messages keep their number, so positions stay right.
        beginDelete: () => () => {},
        reload: load
    };

    // Not the same function, so that the open transcript looks again once loaded.
    const beforeLoad: typeof actions.markRead = (...args) => actions.markRead(...args);

    return {
        start: load,
        updateChannels(channels: readonly Channel[]) {
            const next = new Map<string, bigint>();
            for (const { id, latestMessageId } of channels) {
                const number = messageNumber(latestMessageId);
                if (number !== undefined) next.set(id, number);
            }
            // The host leaves out positions of channels that the member cannot see.
            // Another device may have changed one that comes back. One that was
            // here without messages has none, and its first message is announced to
            // everybody at once, who must not all ask the host then.
            const back = loaded && [...next.keys()].some(id => !listed.has(id));
            if (!numbered()) counts.clear();
            // A deleted message may have been one of those that were counted.
            let deleted = false;
            for (const [id, { count }] of counts) {
                const now = next.get(id);
                const older = now !== undefined && now < (latest.get(id) ?? 0n);
                deleted ||= older && count > 0;
                if (older || now === undefined || !listed.has(id)) counts.delete(id);
            }
            latest = next;
            listed = new Set(channels.map(({ id }) => id));
            if (back || deleted) void load();
        },
        finish,
        stop,
        snapshot: () => ({
            mentions: new Map([...counts.keys()].flatMap(id => mentions(id) ? [[id, mentions(id)] as const] : [])),
            ...actions, markRead: loaded ? actions.markRead : beforeLoad, loaded, unread: new Set([...latest.keys()].filter(unread)),
            newAfter: line?.after === undefined ? undefined : { channel: line.channel, number: line.after }
        })
    };
}
