import type { Message } from "./chat";

const pause = 5000;
const preview = 200;

// Says what a sighted reader would notice at the end of the list. Older pages,
// edits and the reader's own messages stay silent. A busy channel gets one
// count every few seconds instead of a queue the reader cannot catch up with.
export function createAnnouncer(say: (text: string) => void, later: (run: () => void, delay: number) => unknown = setTimeout) {
    let known: Set<string> | undefined;
    let waiting: string[] = [];
    let quiet = false;
    let stopped = false;
    function flush() {
        if (stopped) return;
        quiet = waiting.length > 0;
        if (!quiet) return;
        say(waiting.length === 1 ? waiting[0] : `${waiting.length} new messages`);
        waiting = [];
        later(flush, pause);
    }
    return {
        update(messages: Message[], own: string, name: (id: string) => string | undefined) {
            const first = !known;
            const latest = messages.findLastIndex(message => known?.has(message.id));
            // Without a known message in between, this is another part of the history.
            const fresh = first || latest < 0 && known!.size ? [] : messages.slice(latest + 1);
            known = new Set(messages.map(message => message.id));
            for (const { authorId, content, attachments } of fresh) if (authorId !== own) {
                const text = Array.from(content);
                waiting.push((name(authorId) ?? "Unknown member") + ": " + (text.length > preview ? text.slice(0, preview).join("") + "…" : content || "") +
                    (attachments?.length ? (content ? ", " : "") + (attachments.length === 1 ? "1 attachment" : attachments.length + " attachments") : ""));
            }
            if (!quiet) flush();
        },
        stop() { stopped = true; }
    };
}
