import { forumSequence, type ForumMessage, type ForumThread, type ForumThreadDetail, type ForumThreadPage } from "./forum";

// One unbroken run of replies up to the newest one that was read. `nextCursor`
// continues below the first of them.
export interface LoadedThread {
    thread: ForumThread;
    starter: ForumMessage;
    replies: ForumMessage[];
    nextCursor: string | null;
    // The host has no pages and may hold later replies that it cannot send.
    truncated: boolean;
}

const LEGACY_MESSAGES = 200;

export function isThreadPage(result: ForumThreadDetail | ForumThreadPage): result is ForumThreadPage {
    return "nextCursor" in result;
}

function firstPage(result: ForumThreadDetail | ForumThreadPage): LoadedThread {
    if (isThreadPage(result)) {
        const { thread, starter, messages, nextCursor } = result;
        return { thread, starter, replies: messages, nextCursor, truncated: false };
    }
    const [starter, ...replies] = result.messages;
    return { thread: result.thread, starter, replies, nextCursor: null, truncated: result.messages.length >= LEGACY_MESSAGES };
}

// The newest page again. Keep the older replies only when the page reaches the
// ones already loaded. Otherwise more than a page arrived in between, and what
// is missing would not show, so start again from this page.
export function refreshThread(old: LoadedThread | undefined, result: ForumThreadDetail | ForumThreadPage): LoadedThread {
    const next = firstPage(result);
    if (!old?.replies.length || next.nextCursor === null) return next;
    const first = forumSequence(next.replies[0]);
    if (first > forumSequence(old.replies[old.replies.length - 1])) return next;
    const older = old.replies.filter(reply => forumSequence(reply) < first);
    return older.length ? { ...next, replies: [...older, ...next.replies], nextCursor: old.nextCursor } : next;
}

// An older page fits only if nothing moved the start of the run meanwhile.
export function prependReplies(old: LoadedThread | undefined, cursor: string, page: ForumThreadPage) {
    if (!old || old.nextCursor !== cursor) return old;
    return { ...old, replies: [...page.messages, ...old.replies], nextCursor: page.nextCursor };
}
