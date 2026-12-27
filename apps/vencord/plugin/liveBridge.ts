import { createLive, type LiveConnect } from "./live";

type Notice = "refresh" | "resync" | "reads" | "idle" | "closed" | "revoked";

// Vencord native helpers use request/response IPC. Hold one request until
// something changes and coalesce bursts while the renderer fetches history.
export function liveBridge(connect: LiveConnect, follow: { reads?: boolean; } = {}) {
    let pending: Notice | undefined;
    let waiting: ((value: Notice) => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let ready = false;
    let reconnecting = false;
    let reads = false;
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
    }, () => notify("revoked"), follow.reads ? { reads() {
        // Keep it beside any other notice, so that neither replaces the other.
        if (waiting) notify("reads");
        else reads = true;
    } } : {});
    return {
        wait(): Promise<Notice> {
            if (waiting) throw new Error("Already waiting for live updates");
            if (pending) {
                const value = pending;
                if (value === "refresh" || value === "resync") pending = undefined;
                return Promise.resolve(value);
            }
            if (reads) {
                reads = false;
                return Promise.resolve("reads");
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
