import type { Message } from "./chat";

const pause = 5000;
const preview = 200;

// Marks that Discord draws instead of showing.
const marks: [RegExp, string][] = [
    [/\|\|[\s\S]+?\|\|/g, "spoiler"],
    [/```(?:\w+\n)?([\s\S]+?)```/g, "$1"],
    [/`([^`]+)`/g, "$1"],
    [/<a?:(\w+):\d+>/g, "$1"],
    [/<(?:@[!&]?|#)\d+>/g, "mention"],
    [/<t:-?\d+(?::\w)?>/g, "time"],
    [/\[([^\]\n]+)\]\(<?https?:[^)\s]+\)/gi, "$1"],
    [/<?https?:\/\/[^\s>]+>?/gi, "link"],
    [/^(?:#{1,3}|-#|>{1,3}) +/gm, ""],
    [/\*\*(?=\S)([\s\S]+?)\*\*/g, "$1"],
    [/__(?=\S)([\s\S]+?)__/g, "$1"],
    [/~~(?=\S)([\s\S]+?)~~/g, "$1"],
    [/\*(?=\S)([^*]+?)\*/g, "$1"],
    [/(?<!\w)_(?=\S)([^_]+?)_(?!\w)/g, "$1"]
];

export function spoken({ content, attachments, poll, stickers }: Pick<Message, "content" | "attachments" | "poll" | "stickers">) {
    const text = Array.from((poll ? content : marks.reduce((result, [mark, plain]) => result.replace(mark, plain), content)).trim());
    const files = attachments?.length;
    return [
        text.length > preview ? text.slice(0, preview).join("") + "…" : text.join(""),
        poll && "poll",
        ...stickers?.map(({ name }) => "sticker " + name) ?? [],
        files && (files === 1 ? "1 attachment" : files + " attachments")
    ].filter(Boolean).join(", ");
}

// Says what a sighted reader would notice at the end of the list. Older pages,
// edits and the reader's own messages stay silent. A busy channel gets one
// count every few seconds instead of a queue the reader cannot catch up with.
export function createAnnouncer(say: (text: string) => void, later: (run: () => void, delay: number) => unknown = setTimeout) {
    let known: Set<string> | undefined;
    let current = new Map<string, Message>();
    let nameOf: (id: string) => string | undefined = () => undefined;
    // Only IDs wait. A message can be edited or deleted before its turn.
    let waiting: string[] = [];
    let said: Message | undefined;
    let quiet = false;
    let stopped = false;
    function flush() {
        if (stopped) return;
        const next = waiting.flatMap(id => current.get(id) ?? []);
        waiting = [];
        quiet = next.length > 0;
        if (!quiet) return;
        said = next.length === 1 ? next[0] : undefined;
        say(said ? (nameOf(said.authorId) ?? "Unknown member") + ": " + spoken(said) : `${next.length} new messages`);
        later(flush, pause);
    }
    return {
        // Without messages, the channel can no longer be read.
        update(messages: Message[] | undefined, own: string, name: (id: string) => string | undefined) {
            nameOf = name;
            const first = !known;
            const latest = messages?.findLastIndex(message => known?.has(message.id)) ?? -1;
            // Without a known message in between, this is another part of the history.
            const fresh = !messages || first || latest < 0 && known!.size ? [] : messages.slice(latest + 1);
            if (messages) known = new Set(messages.map(message => message.id));
            current = new Map(messages?.map(message => [message.id, message]));
            waiting.push(...fresh.filter(({ authorId }) => authorId !== own).map(({ id }) => id));
            // The region still holds the last text for anyone who reads the page.
            if (said && current.get(said.id)?.content !== said.content) {
                said = undefined;
                say("");
            }
            if (!quiet) flush();
        },
        stop() { stopped = true; }
    };
}
