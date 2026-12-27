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

export type LiveConnect = (query: string, handlers: LiveHandlers) => LiveSocket;

const WAIT_MS = 10_000;
const PING_MS = 15_000;
const MAX_RETRY_MS = 30_000;

function parse(text: string): (Cursor & { op: "ready" | "reset" | "event" | "pong"; }) | undefined {
    if (typeof text !== "string" || text.length > 1024) return;
    try {
        const frame = JSON.parse(text);
        if (typeof frame?.epoch !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(frame.epoch) ||
            !Number.isSafeInteger(frame.seq) || frame.seq < 0) return;
        if (frame.op === "event") {
            if (!["create", "update", "delete"].includes(frame.kind)) return;
        } else if (!["ready", "reset", "pong"].includes(frame.op)) return;
        return { op: frame.op, epoch: frame.epoch, seq: frame.seq };
    } catch {
        return;
    }
}

// One subscription per channel. The socket only signals that the authoritative
// history may have changed. No message content or credentials pass through it.
// `reads` asks the host to announce that another device of this member changed
// what they have read. Pass it only for a host that offers it: an older one ends
// the connection as if the member had been signed out.
export function createLive(connect: LiveConnect, invalidate: () => void, status?: (ready: boolean) => void, revoked?: () => void,
    { reads }: { reads?: () => void; } = {}) {
    let cursor: Cursor | undefined;
    let retry = 1000;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    let socket: LiveSocket | undefined;

    function stop() {
        stopped = true;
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
            clearTimeout(timer);
            socket?.close();
            socket = undefined;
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
            // Not part of the numbered events, and without anything in it.
            if (reads && ready && text === '{"op":"reads"}') return reads();
            const frame = parse(text);
            if (!frame) return close();
            const { op, epoch, seq } = frame;
            const matches = next?.epoch === epoch && next.seq === seq;
            if (op === "reset" && !ready) {
                next = { epoch, seq };
                return;
            }
            if (op === "ready" && !ready && (!next || matches)) {
                cursor = next = { epoch, seq };
                ready = true;
                clearTimeout(timer);
                timer = setTimeout(ping, PING_MS);
                status?.(true);
                if (reads) {
                    try {
                        socket?.send('{"op":"reads"}');
                    } catch {
                        return close();
                    }
                }
                // Refresh even on the first connection to cover a change
                // between fetching history and subscribing to this channel.
                invalidate();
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
    return { stop };
}
