import { parseLiveFrame } from "./live";

// "resume" is a reconnect that missed no edit or deletion.
type Notice = "resync" | "resume" | "create" | "event" | "catalog" | "activity" | "offline";
type Cursor = Pick<NonNullable<ReturnType<typeof parseLiveFrame>>, "epoch" | "seq">;
const FRAME_LIMIT = 1024;
const TIMEOUT = 12_000;
// The host replays at most 32 notices, and the lab accepts one write a second.
const WINDOW = 5000;
const MAX_FRAMES = 256;
const FLOOD_WAIT = 10_000;
const MAX_FLOOD_WAIT = 300_000;
const QUIET = 60_000;

export function watchWebLive(host: string, origin: string, scope: string, notify: (notice: Notice) => void) {
    if (origin !== "https://" + host || !/^[a-z0-9-]{1,128}$/.test(scope)) return;
    let stopped = false;
    let controller: AbortController | undefined;
    let retryTimer: ReturnType<typeof setTimeout>;
    let cursor: Cursor | undefined;
    let delay = 1000;
    let floodWait = 0;
    let offline = false;

    function lose() {
        if (offline) return;
        offline = true;
        notify("offline");
    }

    async function connect() {
        const attempt = controller = new AbortController();
        const current = () => controller === attempt && !stopped;
        let next = cursor;
        let ready = false;
        let reset = false;
        let started = performance.now();
        let frames = 0;
        let changed = !cursor;
        const opened = started;
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        attempt.signal.addEventListener("abort", () => clearTimeout(watchdog), { once: true });
        function expectFrame() {
            clearTimeout(watchdog);
            if (!attempt.signal.aborted) watchdog = setTimeout(() => attempt.abort(), TIMEOUT);
        }
        function receive(line: string) {
            if (!current() || attempt.signal.aborted) throw new Error("Stream ended");
            // Each notice costs work here, so a flood ends the stream.
            if (performance.now() - started >= WINDOW) {
                started = performance.now();
                frames = 0;
            }
            if (++frames > MAX_FRAMES) {
                floodWait = Math.min(Math.max(floodWait * 2, FLOOD_WAIT), MAX_FLOOD_WAIT);
                throw new Error("Too many live frames");
            }
            const frame = parseLiveFrame(line);
            if (!frame) throw new Error("Invalid live frame");
            const { op, epoch, seq, kind } = frame;
            const matches = next?.epoch === epoch && next.seq === seq;
            if (op === "ready" && !ready && (!next || matches)) {
                cursor = next = { epoch, seq };
                ready = true;
                reset = offline = false;
                notify(changed ? "resync" : "resume");
            } else if (op === "reset" && !ready && !reset) {
                reset = changed = true;
                next = { epoch, seq };
            } else if (op === "event" && !reset && next?.epoch === epoch && seq === next.seq + 1) {
                next = { epoch, seq };
                if (kind !== "create") changed = true;
                if (ready) {
                    cursor = next;
                    notify(kind === "create" ? kind : "event");
                }
            } else if (ready && matches && (op === "pong" || op === "catalog" || op === "activity")) {
                delay = 1000;
                // One heartbeat between two floods is not a quiet stream.
                if (performance.now() - opened >= QUIET) floodWait = 0;
                if (op !== "pong") notify(op);
            } else {
                throw new Error("Discontinuous live stream");
            }
            expectFrame();
        }
        try {
            expectFrame();
            const query = cursor ? `?epoch=${cursor.epoch}&seq=${cursor.seq}` : "";
            const response = await fetch(`${origin}/v1/public/live/${scope}${query}`, {
                signal: attempt.signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store"
            });
            if (response.status !== 200 || !response.body ||
                response.headers.get("content-type")?.split(";", 1)[0] !== "application/x-ndjson") {
                await response.body?.cancel();
                throw new Error("Live stream unavailable");
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder("utf-8", { fatal: true });
            let tail = "";
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const lines = decoder.decode(value, { stream: true }).split("\n");
                    lines[0] = tail + lines[0];
                    tail = lines.pop()!;
                    if (tail.length > FRAME_LIMIT) throw new Error("Oversized live frame");
                    for (const line of lines) receive(line);
                }
            } finally {
                await reader.cancel().catch(() => {});
            }
        } catch {
            // An authorized read determines whether the host is down or the channel is gone.
        } finally {
            clearTimeout(watchdog);
            attempt.abort();
        }
        if (!current()) return;
        controller = undefined;
        lose();
        if (stopped) return;
        retryTimer = setTimeout(connect, Math.max(delay, floodWait));
        delay = Math.min(delay * 2, 60_000);
    }

    function cancel() {
        clearTimeout(retryTimer);
        const previous = controller;
        controller = undefined;
        previous?.abort();
    }
    function visibility() {
        cancel();
        if (document.hidden) lose();
        else {
            offline = true;
            notify("offline");
            if (!stopped) void connect();
        }
    }
    document.addEventListener("visibilitychange", visibility);
    if (!document.hidden) void connect();
    return () => {
        stopped = true;
        cancel();
        document.removeEventListener("visibilitychange", visibility);
    };
}
