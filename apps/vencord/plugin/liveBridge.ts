import { createLive, type LiveConnect, threadTarget } from "./live";

// `unread` has the newest message of each channel that got one, and how many
// messages since the last notice mention the member, if any do.
export type Unread = { unread: [channel: string, message: string, mentions?: number][]; };
// The private threads that have a new message, or that the member was added to.
export type ThreadNews = { threads: [thread: string, channel: string, message?: string][]; };
type Notice = Unread | ThreadNews | "refresh" | "resync" | "offline" | "reads" | "idle" | "closed" | "revoked";
// "refresh": read the messages now, and the next change will be announced.
// "offline": no change will be announced, so keep polling.
// "gone": the member has lost the watched thread. It comes for threads only.
type MessageNotice = "refresh" | "offline" | "gone" | "idle" | "closed";

const MAX_CHANNELS = 200;
const MAX_TYPISTS = 50;
// A member can be in more. The lists of threads have the others.
const MAX_THREADS = 100;

// Vencord native helpers use request/response IPC. Hold one request until
// something changes and coalesce bursts while the renderer fetches history.
export function liveBridge(connect: LiveConnect, follow: { reads?: boolean; unread?: boolean; mentions?: boolean; typing?: boolean; threads?: boolean; } = {}) {
    let pending: Notice | undefined;
    let waiting: ((value: Notice) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ready = false;
    let reconnecting = false;
    let readsPending = false;
    const news = new Map<string, [message: string, mentions?: number]>();
    function takeNews(): Unread {
        const unread = Array.from(news, ([name, rest]): Unread["unread"][number] => [name, ...rest]);
        news.clear();
        return { unread };
    }
    const threadNews = new Map<string, [channel: string, message?: string]>();
    function takeThreads(): ThreadNews {
        const threads = Array.from(threadNews, ([id, rest]): ThreadNews["threads"][number] => [id, ...rest]);
        threadNews.clear();
        return { threads };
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
    type TypingNotice = string[] | "reset" | "closed";
    let typingIn: string | undefined;
    let typingWaiting: ((value: TypingNotice) => void) | undefined;
    let typingTimer: ReturnType<typeof setTimeout>;
    let typingReset = false;
    let stopped = false;
    const typists = new Set<string>();
    function answerTyping(value: TypingNotice) {
        const resolve = typingWaiting;
        typingWaiting = undefined;
        clearTimeout(typingTimer);
        resolve?.(value);
    }
    function resetTyping() {
        typists.clear();
        typingReset = !typingWaiting;
        answerTyping("reset");
    }
    function nextTyping(name: string, fresh = false): Promise<TypingNotice> {
        if (!follow.typing || stopped) return Promise.resolve("closed");
        answerTyping("closed");
        if (fresh || name !== typingIn) {
            typists.clear();
            typingReset = false;
            typingIn = name;
        }
        if (typingReset) {
            typingReset = false;
            return Promise.resolve("reset");
        }
        if (typists.size) {
            const members = [...typists];
            typists.clear();
            return Promise.resolve(members);
        }
        return new Promise(resolve => {
            typingWaiting = resolve;
            typingTimer = setTimeout(() => answerTyping([]), 20_000);
        });
    }
    function selectMessages(name?: string) {
        // End the old channel's request before the new one can wait.
        if (messageWaiting) tell("closed");
        messagePending = undefined;
        if (channel !== name && channel === typingIn) resetTyping();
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
            resetTyping();
            reconnecting = true;
            queueMicrotask(() => { if (!ready) notify("offline"); });
        },
        revoked: () => notify("revoked"),
        reads: follow.reads ? () => {
            // Keep this alongside the directory notice when both arrive together.
            if (waiting) notify("reads");
            else readsPending = true;
        } : undefined,
        mentions: follow.mentions,
        unread: follow.unread ? (name, message, mentions = 0) => {
            // No community has more channels than this.
            if (news.size < MAX_CHANNELS || news.has(name)) {
                const [last, before = 0] = news.get(name) ?? [];
                const count = before + (message === last ? 0 : mentions);
                news.set(name, count ? [message, count] : [message]);
            }
            if (waiting) notify(takeNews());
        } : undefined,
        threads: follow.threads ? (thread, name, message) => {
            if (threadNews.size < MAX_THREADS || threadNews.has(thread)) {
                // Somebody added who then got a message has both to look at.
                const last = message ?? threadNews.get(thread)?.[1];
                threadNews.set(thread, last ? [name, last] : [name]);
            }
            if (waiting) notify(takeThreads());
        } : undefined,
        typing: follow.typing ? members => {
            if (channel !== typingIn) return;
            if (typingWaiting) answerTyping(members);
            else for (const id of members) if (typists.size < MAX_TYPISTS) typists.add(id);
        } : undefined,
        messages(notice) {
            if (channel === undefined) return;
            const thread = channel.startsWith(threadTarget(""));
            tell(notice === "watching" || notice === "changed" ? "refresh" : notice === "refused" && thread ? "gone" : "offline");
            // The channel may be gone or hidden. The directory knows.
            if (notice === "refused" && !thread) {
                resetTyping();
                notify("refresh");
            }
        }
    });
    return {
        nextMessages,
        nextTyping,
        sendTyping(name: string) {
            if (name === channel) session.typed();
        },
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
            if (threadNews.size) return Promise.resolve(takeThreads());
            return new Promise(resolve => {
                waiting = resolve;
                // Every client gets a live notice at the same moment. With one fixed
                // wait after it, all would read their forum together from then on.
                timer ??= setTimeout(() => notify(ready ? "idle" : "offline"), ready ? 16_000 + Math.random() * 8000 : 4000);
            });
        },
        stop() {
            stopped = true;
            answerTyping("closed");
            selectMessages();
            session.stop();
            notify("closed");
        }
    };
}
