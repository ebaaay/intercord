import type { createChat } from "./chat";

type Directory = Awaited<ReturnType<ReturnType<typeof createChat>["community"]>>;

// A reconnect or foreground event can arrive while the minute poll is in flight.
// Coalesce those notices, but never lose the read owed after the last one.
export function createDirectoryRefresh(previous: Directory, read: () => Promise<Directory>,
    apply: (next: Directory | undefined) => void, hidden: () => boolean, resume: { current: Directory | undefined; }) {
    let stopped = false;
    let busy = false;
    let queued = false;
    let replacement: Directory | undefined;

    async function refresh() {
        if (stopped || hidden()) return;
        if (replacement) {
            resume.current = replacement;
            return;
        }
        if (busy) {
            queued = true;
            return;
        }
        busy = true;
        queued = false;
        let next: Directory | undefined;
        try {
            next = await read();
        } catch {
            // Keep the last directory. Retry only if another notice arrived.
        }
        busy = false;
        if (stopped) return;
        if (next && (next.id !== previous.id || next.origin !== previous.origin ||
            next.guildSnapshot?.id !== previous.guildSnapshot?.id ||
            next.messageActions?.version !== previous.messageActions?.version)) {
            stopped = true;
            apply(undefined);
        } else if (next && JSON.stringify(next) !== JSON.stringify(previous)) {
            // Apply removals now. Only the effect for this exact snapshot can inherit a queued read.
            replacement = next;
            if (queued) resume.current = next;
            apply(next);
        } else if (queued) {
            refresh();
        }
    }

    const pending = resume.current === previous;
    resume.current = undefined;
    if (pending) refresh();
    return { refresh, stop() { stopped = true; } };
}
