import { Button } from "@components/Button";
import type { ScrollerBaseRef } from "@vencord/discord-types";
import { ScrollerAuto, useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";

import { forum as ForumApi } from "./api";
import { type ForumMessage, type ForumTag, type ForumThread } from "./forum";
import { isThreadPage, prependReplies, refreshThread, type LoadedThread } from "./forumThreadPages";
import { ForbiddenResponse, UnauthorizedResponse } from "./chat";
import type { ReplyDraft } from "./draft";
import { EmojiText } from "./CustomEmoji";
import type { EmojiView } from "./emojiList";
import { LoadOlder } from "./LoadOlder";
import { AutoModBlock } from "./autoModBlock";
import { limitText, RateLimitedResponse, unlessLimited, type ActiveLimit } from "./rateLimit";
import { InviteWarning } from "./InviteWarning";
import { RateLimitNotice } from "./RateLimitNotice";
import { TimeoutNotice } from "./TimeoutNotice";
import type { Room } from "./room";
import { forumMemberName } from "./memberProfile";
import { chat } from "./discordParts";
import { RowList, useListItem } from "./listNavigator";
import { focusHeading } from "./rowFocus";

function ThreadMessage({ message, author, rowRef, emoji }: { emoji?: EmojiView; message: ForumMessage; author: string; rowRef?: React.Ref<HTMLLIElement>; }) {
    const id = "ic-thread-post-" + message.id;
    const date = new Date(message.createdAt);
    return <li key={message.id} ref={rowRef} className="ic-forum-message">
        <div {...useListItem(message.id)} role="article" aria-labelledby={`${id}-author ${id}-time ${id}-text`}>
            <strong id={id + "-author"}><bdi>{author}</bdi></strong>
            <time id={id + "-time"} className="ic-forum-time" dateTime={date.toISOString()}>{date.toLocaleString()}</time>
            <p id={id + "-text"}><EmojiText text={message.content} view={emoji} /></p>
        </div>
    </li>;
}

export function ForumThreadView({ room, thread, tags, onBack, onMissing, onUpdated, threadReload, limited, waitSeconds, setLimited, draft, update }: {
    limited: ActiveLimit | undefined; waitSeconds: number; setLimited: (limit: ActiveLimit | undefined) => void;
    draft: ReplyDraft; update: (change: (draft: ReplyDraft) => ReplyDraft) => void;
    room: Room; thread: ForumThread; tags: ForumTag[]; onBack: () => void; onMissing: (focused: boolean) => void; onUpdated: (thread: ForumThread) => void;
    threadReload: React.MutableRefObject<(idle?: boolean) => void>;
}) {
    const { address, server: { origin, id, members, canSend }, channel, session, revoked } = room;
    const [loaded, setLoaded] = useState<{ threadId: string; detail: LoadedThread; }>();
    const [older, setOlder] = useState<{ cursor: string; state: "loading" | "failed"; }>();
    const [offlineThreadId, setOfflineThreadId] = useState<string>();
    const [error, setError] = useState<{ threadId: string; message: string; }>();
    const reply = draft.text;
    const [busy, setBusy] = useState(false);
    const updateAttempt = useRef<{ key: string; nonce: string } | undefined>(undefined);
    const firstReply = useRef<HTMLLIElement>(null);
    const anchor = useRef<{ row: HTMLElement; top: number; first?: string; } | undefined>(undefined);
    const view = useRef<{ open: boolean; }>({ open: true });
    const reload = useRef<(idle?: boolean) => void>(() => {});
    // Keep the button once it was used, as in Transcript.tsx, so it does not vanish under the focus.
    const [paged, setPaged] = useState(false);
    const [restarted, setRestarted] = useState(false);
    const restart = useRef<() => Promise<void>>(async () => {});
    const page = useRef<HTMLDivElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    // Replies that the member may no longer read must not stay on the screen.
    const leave = () => onMissing(!!page.current?.contains(document.activeElement));
    const focusReply = () => page.current?.querySelector<HTMLElement>(".ic-forum-composer textarea")?.focus();
    useLayoutEffect(() => focusHeading(heading.current), []);
    // Sending disables the form, which drops focus.
    const wasSending = useRef(false);
    useLayoutEffect(() => {
        if (wasSending.current && !busy && document.activeElement === document.body) focusReply();
        if (!busy) wasSending.current = false;
    }, [busy]);
    const detail = loaded?.threadId === thread.id ? loaded.detail : undefined;
    const cursor = detail?.nextCursor ?? undefined;
    // A failure or a pending read belongs to one cursor, so a reset clears it.
    const olderState = cursor !== undefined && older?.cursor === cursor ? older.state : undefined;
    const offline = offlineThreadId === thread.id;
    const errorMessage = error?.threadId === thread.id ? error.message : undefined;
    const canModerate = !!ForumApi && canSend === true && channel.canModerate === true && !!session;
    const canReply = !!session && !!ForumApi && canSend === true && channel.canPost === true &&
        !thread.locked && !thread.archived;
    // Until when the host wants no more reads. Any answer from it ends that.
    const restUntil = useRef(0);
    useEffect(() => {
        let latest = 0, stopped = false, failed = false;
        async function load(restart = false, quiet = false) {
            if (!ForumApi || !session) return;
            const generation = ++latest;
            failed = false;
            if (!quiet) setOfflineThreadId(undefined);
            try {
                const result = unlessLimited(await ForumApi.forumThread(address, origin, id, channel.id, thread.id, session.visit));
                if (stopped || generation !== latest) return;
                if (result === "revoked") return revoked();
                if (result === "missing") return leave();
                if (result === "expired") throw new Error("Unexpected forum thread response");
                restUntil.current = 0;
                setLoaded(old => ({
                    threadId: thread.id, detail: refreshThread(!restart && old?.threadId === thread.id ? old.detail : undefined, result)
                }));
                if (restart) setRestarted(true);
                setOfflineThreadId(undefined);
                onUpdated(result.thread);
            } catch (err) {
                if (stopped || generation !== latest) return;
                if (err instanceof ForbiddenResponse || err instanceof UnauthorizedResponse) return revoked();
                if (err instanceof RateLimitedResponse) restUntil.current = err.limited.until;
                failed = true;
                setOfflineThreadId(thread.id);
            }
        }
        reload.current = idle => {
            if (idle && performance.now() < restUntil.current) return;
            if (!idle || failed || !document.hidden) void load(false, idle);
        };
        restart.current = () => load(true);
        void load();
        return () => { stopped = true; reload.current = () => {}; restart.current = async () => {}; };
    }, [address, origin, id, channel.id, thread.id, session, revoked]);
    useEffect(() => {
        threadReload.current = idle => reload.current(idle);
        return () => { threadReload.current = () => {}; };
    }, [threadReload]);
    useEffect(() => {
        const current = { open: true };
        view.current = current;
        return () => { current.open = false; };
    }, [address, origin, id, channel.id, thread.id, session]);
    // Older replies go in above the first one. Move the scroller by as much as
    // that row moved, so the reader keeps their place. New ones only scroll for
    // someone who was at the end or has just replied.
    const scroller = useRef<ScrollerBaseRef>(null);
    const atEnd = useRef(false);
    const newest = detail?.replies.at(-1)?.id;
    const seenNewest = useRef(newest);
    const replied = useRef<string | undefined>(undefined);
    function measureEnd() {
        atEnd.current = (scroller.current?.getDistanceFromBottom() ?? Infinity) < 48;
    }
    useLayoutEffect(() => {
        const saved = anchor.current;
        anchor.current = undefined;
        const added = !!seenNewest.current && newest !== seenNewest.current;
        seenNewest.current = newest;
        // A page that was not used leaves an anchor for replies that never came.
        if (saved?.row.isConnected && detail?.replies[0]?.id === saved.first) {
            const to = (scroller.current?.getDistanceFromTop() ?? 0) + saved.row.getBoundingClientRect().top - saved.top;
            scroller.current?.scrollTo({ to, animate: false });
        } else if (added && atEnd.current || replied.current && detail?.replies.some(({ id }) => id === replied.current)) {
            replied.current = undefined;
            scroller.current?.scrollToBottom({ animate: false });
        }
        measureEnd();
    }, [detail?.replies]);
    async function loadOlder() {
        if (!ForumApi || !session || cursor === undefined || olderState === "loading") return;
        const { current } = view;
        setPaged(true);
        setRestarted(false);
        setOlder({ cursor, state: "loading" });
        try {
            const result = unlessLimited(await ForumApi.forumThread(address, origin, id, channel.id, thread.id, session.visit, cursor));
            if (!current.open) return;
            if (result === "revoked") return revoked();
            if (result === "missing") return leave();
            // This place in the thread is lost, so go on from the newest page.
            if (result === "expired") {
                await restart.current();
                if (current.open) setOlder(undefined);
                return;
            }
            if (!isThreadPage(result)) throw new Error("Forum pages unavailable");
            restUntil.current = 0;
            const row = firstReply.current;
            anchor.current = row ? { row, top: row.getBoundingClientRect().top, first: result.messages[0]?.id } : undefined;
            setLoaded(old => {
                if (old?.threadId !== thread.id) return old;
                const detail = prependReplies(old.detail, cursor, result);
                return detail && detail !== old.detail ? { ...old, detail } : old;
            });
        } catch (err) {
            if (!current.open) return;
            if (err instanceof ForbiddenResponse || err instanceof UnauthorizedResponse) return revoked();
            if (err instanceof RateLimitedResponse) restUntil.current = err.limited.until;
            session.check();
            setOlder({ cursor, state: "failed" });
        }
    }
    async function sendReply(event: React.FormEvent) {
        event.preventDefault();
        if (!canReply || busy || waitSeconds) return;
        const text = reply;
        if (!text.trim()) return;
        // Not the field's maxLength, which counts an emoji as two or more. The host does not.
        if (Array.from(text).length > 2000) return setError({ threadId: thread.id, message: "Use at most 2,000 characters." });
        const { attempt } = draft;
        const nonce = attempt?.key === text ? attempt.nonce : crypto.randomUUID();
        update(current => ({ ...current, attempt: { key: text, nonce } }));
        wasSending.current = true;
        setBusy(true);
        setError(undefined);
        setLimited(undefined);
        try {
            const result = unlessLimited(await ForumApi!.forumReply(address, origin, id, channel.id, thread.id,
                { nonce, content: text }, session!.visit));
            if (session && result.message.authorId !== session.memberId) {
                session.disconnect();
                throw new Error("Unexpected sender");
            }
            replied.current = result.message.id;
            // The answer can come after going back and writing something else.
            update(current => current.attempt?.nonce !== nonce ? current : { text: current.text === text ? "" : current.text });
            reload.current();
        } catch (err) {
            if (err instanceof AutoModBlock) {
                update(current => current.attempt?.nonce === nonce ? { text: current.text } : current);
                setError({ threadId: thread.id, message: err.message });
                return;
            }
            if (err instanceof UnauthorizedResponse) return revoked();
            if (err instanceof RateLimitedResponse) return setLimited(err.limited);
            session?.check();
            setError({ threadId: thread.id, message: err instanceof Error ? err.message : "Reply failed" });
            reload.current();
        } finally {
            setBusy(false);
        }
    }
    async function applyUpdate(changes: { pinned?: boolean; locked?: boolean; archived?: boolean }) {
        if (!canModerate || busy) return;
        const key = JSON.stringify(changes);
        const attempt = updateAttempt.current;
        const nonce = attempt?.key === key ? attempt.nonce : crypto.randomUUID();
        updateAttempt.current = { key, nonce };
        const body = { nonce, ...changes };
        setBusy(true);
        setError(undefined);
        try {
            const result = unlessLimited(await ForumApi!.forumUpdate(address, origin, id, channel.id, thread.id, body, session!.visit));
            updateAttempt.current = undefined;
            onUpdated(result.thread);
            reload.current();
        } catch (err) {
            if (err instanceof UnauthorizedResponse) return revoked();
            session?.check();
            setError({ threadId: thread.id, message: err instanceof RateLimitedResponse ? limitText(err) : err instanceof Error ? err.message : "Update failed" });
            reload.current();
        } finally {
            setBusy(false);
        }
    }
    const shown = detail?.thread ?? thread;
    const row = (message: ForumMessage, first = false) => <ThreadMessage emoji={room.emoji} key={message.id} message={message}
        rowRef={first ? firstReply : undefined} author={forumMemberName(members, message.authorId)} />;
    const tagName = (id: string) => tags.find(tag => tag.id === id)?.name ?? id;
    // Discord's box around this view does not scroll. The replies need their own
    // scroller, and the way back and the reply box stay in sight beside it.
    return <div className={chat.chatContent} role="region" ref={page} aria-label={shown.title + " (thread)"}>
        <div className="ic-forum-toolbar ic-forum-header">
            <Button size="small" variant="secondary" onClick={onBack}>Back to threads</Button>
            <h2 className="ic-ellipsis" ref={heading}>{shown.title}</h2>
        </div>
        <ScrollerAuto className="ic-forum-scroller ic-scroller" ref={scroller} onScroll={measureEnd}>
        <div className="ic-forum">
        <div className="ic-forum-meta">
            {shown.tags.map(tag => <span className="ic-forum-tag" key={tag}>{tagName(tag)}</span>)}
            {shown.visibility === "private" && <span className="ic-forum-flag">Private</span>}
            {shown.pinned && <span className="ic-forum-flag">Pinned</span>}
            {shown.locked && <span className="ic-forum-flag">Locked</span>}
            {shown.archived && <span className="ic-forum-flag">Archived</span>}
        </div>
        {canModerate && <div className="ic-forum-actions">
            <Button size="small" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ pinned: !shown.pinned })}>
                {shown.pinned ? "Unpin" : "Pin"}
            </Button>
            <Button size="small" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ locked: !shown.locked })}>
                {shown.locked ? "Unlock" : "Lock"}
            </Button>
            <Button size="small" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ archived: !shown.archived })}>
                {shown.archived ? "Unarchive" : "Archive"}
            </Button>
        </div>}
        {detail ? <RowList id="intercord-thread" label={"Messages in " + shown.title} className="ic-forum-messages"
            onNavigateNextAtEnd={focusReply}>
            {row(detail.starter)}
            {(cursor !== undefined || paged) && <li key="older" className="ic-status">
                <LoadOlder rows="replies" list="thread" load={() => void loadOlder()}
                    state={olderState ?? (cursor === undefined ? "end" : restarted ? "restarted" : "idle")} />
            </li>}
            {detail.replies.map((message, index) => row(message, index === 0))}
            {detail.truncated && <li key="truncated" className="ic-status">
                This community’s server can only show the first 200 messages. Later replies are saved but not shown here.
            </li>}
        </RowList> : !!session && !!ForumApi && !offline && !errorMessage &&
            <div className="ic-loading" role="status">Loading thread…</div>}
        </div>
        </ScrollerAuto>
        <div className="ic-forum-footer">
        {offline && <div className="ic-status" role="alert">Can’t refresh this thread. <Button size="small" onClick={() => reload.current()}>Retry</Button></div>}
        {errorMessage && <div className="ic-status" role="alert">{errorMessage}</div>}
        {canReply ? <form className="ic-forum-composer" onSubmit={sendReply}>
            <textarea aria-label="Reply to thread" value={reply} rows={2}
                onChange={event => {
                    const { value } = event.target;
                    update(current => ({ ...current, text: value }));
                }} disabled={busy} />
            <InviteWarning text={reply} />
            <RateLimitNotice limit={limited} seconds={waitSeconds} />
            <Button size="small" disabled={busy || waitSeconds > 0 || !reply.trim()} type="submit">Reply</Button>
        </form> : session && <div className="ic-status">
            {room.server.timedOutUntil !== undefined ? <TimeoutNotice until={room.server.timedOutUntil} /> : shown.locked ? "This thread is locked." : shown.archived ? "This thread is archived." : "You don’t have permission to reply."}
        </div>}
        </div>
    </div>;
}
