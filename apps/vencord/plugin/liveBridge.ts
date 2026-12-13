import { createLive, type LiveConnect } from "./live";

type Notice = "refresh" | "idle" | "closed" | "revoked";

// Vencord native helpers use request/response IPC. Hold one request until
// something changes and coalesce bursts while the renderer fetches history.
export function liveBridge(connect: LiveConnect) {
    let pending: Notice | undefined;
    let waiting: ((value: Notice) => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let ready = false;
    function notify(value: Notice) {
        if (pending === "closed" || pending === "revoked") return;
        if (!waiting || value === "closed" || value === "revoked") pending = value;
        if (!waiting) return;
        clearTimeout(timer);
        const resolve = waiting;
        waiting = undefined;
        resolve(value);
    }
    const session = createLive(connect, () => notify("refresh"), active => {
        ready = active;
        if (!active) queueMicrotask(() => notify("refresh"));
    }, () => notify("revoked"));
    return {
        wait(): Promise<Notice> {
            if (waiting) throw new Error("Already waiting for live updates");
            if (pending) {
                const value = pending;
                if (value === "refresh") pending = undefined;
                return Promise.resolve(value);
            }
            return new Promise(resolve => {
                waiting = resolve;
                timer = setTimeout(() => notify(ready ? "idle" : "refresh"), ready ? 20_000 : 4000);
            });
        },
        stop() {
            session.stop();
            notify("closed");
        }
    };
}
