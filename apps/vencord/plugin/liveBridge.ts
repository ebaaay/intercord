import { createLive, type LiveConnect } from "./live";

// `unread` has the newest message of each channel that got one.
export type Unread = { unread: [channel: string, message: string][]; };
type Notice = Unread | "refresh" | "resync" | "offline" | "reads" | "idle" | "closed" | "revoked";
// "refresh": read the messages now, and the next change will be announced.
// "offline": no change will be announced, so keep polling.
type MessageNotice = "refresh" | "offline" | "idle" | "closed";

const MAX_CHANNELS = 200;

// Vencord native helpers use request/response IPC. Hold one request until
// something changes and coalesce bursts while the renderer fetches history.
export function liveBridge(connect: LiveConnect, follow: { reads?: boolean; unread?: boolean; } = {}) {
    let pending: Notice | undefined;
    let waiting: ((value: Notice) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ready = false;
    let reconnecting = false;
    let readsPending = false;
    const news = new Map<string, string>();
    function takeNews(): Unread {
        const unread = [...news];
        news.clear();
        return { unread };
    }
    // An open forum is read again only when idle, because its posts send no notice.
    // Reads and unread notices say nothing about it, so they leave the wait running.
    function notify(value: Notice) {
        if (pending === "closed" || pending === "revoked") return;
        if (pending === "resync" && value === "refresh") return;
        if (value !== "reads" && typeof value !== "object") {
            clearTimeout(timer);
            timer = undefined;
        }
        if (!waiting || value === "closed" || value === "revoked") pending = value;
        if (!waiting) return;
        const resolve = waiting;
        waiting = undefined;
        resolve(value);
    }
    // The messages of one channel have their own waiting request, so that a busy
    // channel never delays a notice about roles or channels.
    let channel: string | undefined;
    let messagePending: MessageNotice | undefined;
    let messageWaiting: ((value: MessageNotice) => void) | undefined;
    let messageTimer: ReturnType<typeof setTimeout>;
    function tell(value: MessageNotice) {
        const resolve = messageWaiting;
        messagePending = resolve ? undefined : value;
        messageWaiting = undefined;
        clearTimeout(messageTimer);
        resolve?.(value);
    }
    function nextMessages(name: string): Promise<MessageNotice> {
        if (channel === undefined || name !== channel) return Promise.resolve("closed");
        if (messageWaiting) throw new Error("Already waiting for message updates");
        if (messagePending) {
            const value = messagePending;
            messagePending = undefined;
            return Promise.resolve(value);
        }
        return new Promise(resolve => {
            messageWaiting = resolve;
            messageTimer = setTimeout(() => tell("idle"), 20_000);
        });
    }
    function selectMessages(name?: string) {
        // End the old channel's request before the new one can wait.
        if (messageWaiting) tell("closed");
        messagePending = undefined;
        channel = name;
        session.watch(name);
    }
    const session = createLive(connect, {
        invalidate() {
            // The operator may have reloaded roles or channels during the outage.
            notify(!ready ? "offline" : reconnecting ? "resync" : "refresh");
            if (ready) reconnecting = false;
        },
        status(active) {
            ready = active;
            if (active) return;
            reconnecting = true;
            queueMicrotask(() => { if (!ready) notify("offline"); });
        },
        revoked: () => notify("revoked"),
        reads: follow.reads ? () => {
            // Keep this alongside the directory notice when both arrive together.
            if (waiting) notify("reads");
            else readsPending = true;
        } : undefined,
        unread: follow.unread ? (name, message) => {
            // No community has more channels than this.
            if (news.size < MAX_CHANNELS || news.has(name)) news.set(name, message);
            if (waiting) notify(takeNews());
        } : undefined,
        messages(notice) {
            if (channel === undefined) return;
            tell(notice === "watching" || notice === "changed" ? "refresh" : "offline");
            // The channel may be gone or hidden. The directory knows.
            if (notice === "refused") notify("refresh");
        }
    });
    return {
        nextMessages,
        watchMessages(name: string) {
            selectMessages();
            selectMessages(name);
            return nextMessages(name);
        },
        unwatchMessages(name: string) {
            if (name === channel) selectMessages();
        },
        wait(): Promise<Notice> {
            if (waiting) throw new Error("Already waiting for live updates");
            if (pending) {
                const value = pending;
                if (value !== "closed" && value !== "revoked") pending = undefined;
                return Promise.resolve(value);
            }
            if (readsPending) {
                readsPending = false;
                return Promise.resolve("reads");
            }
            if (news.size) return Promise.resolve(takeNews());
            return new Promise(resolve => {
                waiting = resolve;
                // Every client gets a live notice at the same moment. With one fixed
                // wait after it, all would read their forum together from then on.
                timer ??= setTimeout(() => notify(ready ? "idle" : "offline"), ready ? 16_000 + Math.random() * 8000 : 4000);
            });
        },
        stop() {
            selectMessages();
            session.stop();
            notify("closed");
        }
    };
}
