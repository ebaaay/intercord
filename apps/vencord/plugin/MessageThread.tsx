import { findExportedComponentLazy } from "@webpack";

import type { Message } from "./chat";
import { discordText } from "./discordText";
import type { ForumThread } from "./forum";
import { messageText, type Names } from "./mentions";

export const ThreadIcon = findExportedComponentLazy("ThreadIcon");

export const createThread = () => discordText("rBIGBL", "Create Thread");
export const viewThread = () => discordText("39d0Wj", "View Thread");

export interface MessageThreads {
    // Missing for whoever may start none.
    start?: (message: Message) => void;
    open: (thread: ForumThread) => void;
}

const NAME_LENGTH = 40;

// As in Discord, a thread without a name of its own has the beginning of its message.
export function threadName(message: Message, names?: Names) {
    const text = messageText(message, names).replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").replace(/[\p{Cs}\p{Bidi_Control}]/gu, "").trim();
    const characters = Array.from(text);
    return (characters.length > NAME_LENGTH ? characters.slice(0, NAME_LENGTH - 1).join("").trimEnd() + "…" : text) || discordText("Nb2/RE", "New Thread");
}

// The thread below the message that it started from.
export function ThreadCard({ thread, open }: { thread: ForumThread; open: (thread: ForumThread) => void; }) {
    return <button className="ic-thread-card" onClick={() => open(thread)}>
        <ThreadIcon size="sm" color="currentColor" aria-hidden />
        <bdi className="ic-ellipsis">{thread.title}</bdi>
        <span className="ic-thread-see">{discordText("eXHkhl", "See Thread ›")}</span>
    </button>;
}
