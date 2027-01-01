interface Cursor {
    epoch: string;
    seq: number;
}

export interface LiveHandlers {
    message(text: string): void;
    close(code?: number): void;
}

export interface LiveSocket {
    send(text: string): void;
    close(): void;
}

// By name, because a callback in the wrong place would still typecheck.
export interface LiveEvents {
    invalidate(): void;
    status?(ready: boolean): void;
    revoked?(): void;
    messages?(notice: MessageNotice): void;
    // Opt in only when the host advertises read state.
    reads?(): void;
    // Another channel than the watched one has a new message. Also opt-in.
    // With `mentions`, also how many of its messages mention this member.
    unread?(channel: string, message: string, mentions?: number): void;
    mentions?: boolean;
    // These members are typing in the watched channel. Also opt-in.
    typing?(members: string[]): void;
    // A private thread of this member has a new message or, without one, they were
    // added to it. Also opt-in.
    threads?(thread: string, channel: string, message?: string): void;
}

export type LiveConnect = (query: string, handlers: LiveHandlers) => LiveSocket;

const WAIT_MS = 10_000;
const PING_MS = 15_000;
const MAX_RETRY_MS = 30_000;
// A member may get a refused channel back without this client hearing of it.
const WATCH_AGAIN_MS = 60_000;

// The member socket also reports on the messages of one channel. Those frames
// have no cursor: after a gap the client asks the host what changed.
export type MessageNotice = "watching" | "changed" | "lost" | "refused";

// What a socket watches: a channel, or a private thread in place of one. No channel
// ID has a colon, so the two never meet.
const THREAD = "thread:";
export const threadTarget = (thread: string) => THREAD + thread;

function parseNotice(text: string): { op: "watching" | "unwatched" | "message"; channel: string; } | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const { op, channel: named, thread, kind } = JSON.parse(text);
        if (thread !== undefined && named !== undefined) return;
        const channel = typeof thread === "string" ? threadTarget(thread) : named;
        if (typeof channel !== "string" || op !== "message" && op !== "watching" && op !== "unwatched") return;
        if (op === "message" && !["create", "update", "delete"].includes(kind)) return;
        return { op, channel };
    } catch {
        return;
    }
}

function parseUnread(text: string, counted: boolean): { channel: string; message: string; mentions?: number; } | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const { op, channel, message, mentions, ...rest } = JSON.parse(text);
        if (op !== "unread" || Object.keys(rest).length || mentions !== undefined && !(counted && Number.isInteger(mentions) && mentions >= 1 && mentions <= 100) || !/^[A-Za-z0-9_-]{1,128}$/.test(channel) ||
            typeof message !== "string" || !/^msg-[1-9][0-9]{0,18}$/.test(message)) return;
        return { channel, message, ...mentions !== undefined && { mentions } };
    } catch {
        return;
    }
}

function parseThread(text: string): { thread: string; channel: string; message?: string; } | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const { op, thread, channel, message, ...rest } = JSON.parse(text);
        if (op !== "thread" || Object.keys(rest).length || typeof thread !== "string" || !/^thread-[1-9][0-9]{0,18}$/.test(thread) ||
            typeof channel !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channel) ||
            message !== undefined && (typeof message !== "string" || !/^fmsg-[1-9][0-9]{0,18}$/.test(message))) return;
        return { thread, channel, ...message !== undefined && { message } };
    } catch {
        return;
    }
}

function parseTyping(text: string): { channel: string; members: string[]; } | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const { op, channel, members, ...rest } = JSON.parse(text);
        if (op !== "typing" || Object.keys(rest).length || typeof channel !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channel) ||
            !Array.isArray(members) ||
            members.length < 1 || members.length > 10 ||
            members.some(id => typeof id !== "string" || !/^m_[A-Za-z0-9_-]{43}$/.test(id))) return;
        return { channel, members };
    } catch {
        return;
    }
}

export function parseLiveFrame(text: string): (Cursor & { op: "ready" | "reset" | "event" | "pong" | "catalog" | "activity"; kind?: "create" | "update" | "delete"; }) | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const frame = JSON.parse(text);
        if (typeof frame?.epoch !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(frame.epoch) ||
            !Number.isSafeInteger(frame.seq) || frame.seq < 0) return;
        if (frame.op === "event") {
            if (!["create", "update", "delete"].includes(frame.kind)) return;
            return { op: "event", epoch: frame.epoch, seq: frame.seq, kind: frame.kind };
        } else if (!["ready", "reset", "pong", "catalog", "activity"].includes(frame.op)) return;
        return { op: frame.op, epoch: frame.epoch, seq: frame.seq };
    } catch {
        return;
    }
}

// One subscription per channel. The socket only signals that the authoritative
// history may have changed. No message content or credentials pass through it.
export function createLive(connect: LiveConnect, { invalidate, status, revoked, messages, reads, unread, mentions, typing, threads }: LiveEvents) {
    let cursor: Cursor | undefined;
    let retry = 1000;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    let socket: LiveSocket | undefined;
    let connected = false;
    let watched: string | undefined;
    let lastTyping = -Infinity;
    let refused = false;
    let again: ReturnType<typeof setTimeout>;

    function ask(channel: string | null) {
        try {
            if (channel?.startsWith(THREAD)) socket?.send(JSON.stringify({ op: "watch", thread: channel.slice(THREAD.length) }));
            else socket?.send(JSON.stringify({ op: "watch", channel, ...typing && channel !== null && { typing: true } }));
        } catch {
            // The heartbeat finds a broken socket, and the next one asks again.
        }
    }

    // This member is typing in the watched channel. The host takes one mark in five
    // seconds and counts from its own check, so leave it some room.
    function typed() {
        const now = performance.now();
        if (!typing || !connected || refused || watched === undefined || watched.startsWith(THREAD) || now - lastTyping < 5500) return;
        lastTyping = now;
        try {
            socket?.send(JSON.stringify({ op: "typing", channel: watched }));
        } catch {
            // As above. A lost mark needs no repeat.
        }
    }

    function settle() {
        refused = false;
        clearTimeout(again);
    }

    function watch(channel?: string) {
        if (channel === watched) return;
        settle();
        watched = channel;
        if (connected) ask(channel ?? null);
    }

    function stop() {
        stopped = true;
        settle();
        clearTimeout(timer);
        socket?.close();
        socket = undefined;
    }

    function start() {
        let closed = false;
        let ready = false;
        let waiting = false;
        // Commit a replay only at ready. A disconnect mid-replay must resume
        // from the last cursor the consumer was actually notified about.
        let next = cursor;

        function close(code?: number) {
            if (closed || stopped) return;
            closed = true;
            connected = false;
            settle();
            clearTimeout(timer);
            socket?.close();
            socket = undefined;
            if (watched !== undefined) messages?.("lost");
            if (code === 1008) {
                stopped = true;
                status?.(false);
                revoked?.();
                return;
            }
            timer = setTimeout(start, retry);
            retry = Math.min(retry * 2, MAX_RETRY_MS);
            status?.(false);
        }

        function ping() {
            waiting = true;
            timer = setTimeout(close, WAIT_MS);
            try {
                socket?.send('{"op":"ping"}');
            } catch {
                close();
            }
        }

        function message(text: string) {
            if (closed || stopped) return;
            if (reads && ready && text === '{"op":"reads"}') return reads();
            const news = unread && ready ? parseUnread(text, !!mentions) : undefined;
            if (news) return unread?.(news.channel, news.message, ...news.mentions ? [news.mentions] : []);
            const added = threads && ready ? parseThread(text) : undefined;
            if (added) return threads?.(added.thread, added.channel, added.message);
            const mark = typing && ready ? parseTyping(text) : undefined;
            if (mark) {
                if (!refused && mark.channel === watched) typing?.(mark.members);
                return;
            }
            const notice = messages && ready ? parseNotice(text) : undefined;
            if (notice) {
                // An answer about a channel that was left meanwhile means nothing.
                if (notice.channel !== watched) return;
                if (notice.op !== "unwatched") {
                    settle();
                    messages?.(notice.op === "message" ? "changed" : "watching");
                    return;
                }
                clearTimeout(again);
                again = setTimeout(() => ask(notice.channel), WATCH_AGAIN_MS);
                // Only the first refusal is news. The view closes a lost channel.
                if (!refused) messages?.("refused");
                refused = true;
                return;
            }
            const frame = parseLiveFrame(text);
            if (!frame) return close();
            const { op, epoch, seq } = frame;
            const matches = next?.epoch === epoch && next.seq === seq;
            if (op === "reset" && !ready) {
                next = { epoch, seq };
                return;
            }
            if (op === "ready" && !ready && (!next || matches)) {
                cursor = next = { epoch, seq };
                ready = connected = true;
                clearTimeout(timer);
                timer = setTimeout(ping, PING_MS);
                status?.(true);
                if (reads || unread || threads) {
                    try {
                        if (reads) socket?.send('{"op":"reads"}');
                        if (unread) socket?.send(mentions ? '{"op":"unread","mentions":true}' : '{"op":"unread"}');
                        if (threads) socket?.send('{"op":"threads"}');
                    } catch {
                        return close();
                    }
                }
                // Refresh even on the first connection to cover a change
                // between fetching history and subscribing to this channel.
                invalidate();
                if (watched !== undefined) ask(watched);
                return;
            }
            if (op === "pong" && waiting && matches) {
                waiting = false;
                retry = 1000;
                clearTimeout(timer);
                timer = setTimeout(ping, PING_MS);
                return;
            }
            if (op === "event" && next?.epoch === epoch) {
                if (seq <= next.seq) return;
                if (seq === next.seq + 1) {
                    next = { epoch, seq };
                    if (ready) {
                        cursor = next;
                        invalidate();
                        // Rights may have changed, perhaps for the better.
                        if (refused && watched !== undefined) ask(watched);
                    }
                    return;
                }
            }
            // A gap, epoch change or inconsistent heartbeat needs a fresh
            // subscription. Never advance a resume cursor over missed events.
            cursor = undefined;
            close();
            invalidate();
        }

        timer = setTimeout(close, WAIT_MS);
        const query = cursor ? `?epoch=${cursor.epoch}&seq=${cursor.seq}` : "";
        try {
            const opened = connect(query, { message, close });
            if (closed || stopped) opened.close();
            else socket = opened;
        } catch {
            close();
        }
    }

    start();
    return { stop, watch, typed };
}
