import { createLive, type LiveConnect } from "./live";

type Notice = "refresh" | "resync" | "idle" | "closed" | "revoked";

// Vencord native helpers use request/response IPC. Hold one request until
// something changes and coalesce bursts while the renderer fetches history.
export function liveBridge(connect: LiveConnect) {
    let pending: Notice | undefined;
    let waiting: ((value: Notice) => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let ready = false;
    let reconnecting = false;
    function notify(value: Notice) {
        if (pending === "closed" || pending === "revoked") return;
        if (pending === "resync" && value === "refresh") return;
        if (!waiting || value === "closed" || value === "revoked") pending = value;
        if (!waiting) return;
        clearTimeout(timer);
        const resolve = waiting;
        waiting = undefined;
        resolve(value);
    }
    const session = createLive(connect, () => {
        // The operator may have reloaded roles or channels during the outage.
        notify(ready && reconnecting ? "resync" : "refresh");
        if (ready) reconnecting = false;
    }, active => {
        ready = active;
        if (!active) {
            reconnecting = true;
            queueMicrotask(() => notify("refresh"));
        }
    }, () => notify("revoked"));
    return {
        wait(): Promise<Notice> {
            if (waiting) throw new Error("Already waiting for live updates");
            if (pending) {
                const value = pending;
                if (value === "refresh" || value === "resync") pending = undefined;
                return Promise.resolve(value);
            }
            return new Promise(resolve => {
                waiting = resolve;
                // Every client gets a live notice at the same moment. With one fixed
                // wait after it, all would read their forum together from then on.
                timer = setTimeout(() => notify(ready ? "idle" : "refresh"), ready ? 16_000 + Math.random() * 8000 : 4000);
            });
        },
        stop() {
            session.stop();
            notify("closed");
        }
    };
}
