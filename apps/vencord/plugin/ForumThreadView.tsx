import { Button } from "@components/Button";
import { useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";

import { forum as ForumApi } from "./api";
import { parseForumThreadDetail, type ForumTag, type ForumThread, type ForumThreadDetail } from "./forum";
import { ForbiddenResponse, UnauthorizedResponse } from "./chat";
import type { Room } from "./room";
import { forumMemberName } from "./forumList";
import { RowList, useListItem } from "./listNavigator";
import { focusHeading } from "./rowFocus";

function ThreadMessage({ message, author }: { message: ForumThreadDetail["messages"][number]; author: string; }) {
    const id = "ic-thread-post-" + message.id;
    const date = new Date(message.createdAt);
    return <li className="ic-forum-message">
        <div {...useListItem(message.id)} role="article" aria-labelledby={`${id}-author ${id}-time ${id}-text`}>
            <strong id={id + "-author"}>{author}</strong>
            <time id={id + "-time"} className="ic-forum-time" dateTime={date.toISOString()}>{date.toLocaleString()}</time>
            <p id={id + "-text"}>{message.content}</p>
        </div>
    </li>;
}

export function ForumThreadView({ room, thread, tags, onBack, onUpdated, threadReload }: {
    room: Room; thread: ForumThread; tags: ForumTag[]; onBack: () => void; onUpdated: (thread: ForumThread) => void;
    threadReload: React.MutableRefObject<(failedOnly?: boolean) => void>;
}) {
    const { address, server: { origin, id, members, canSend }, channel, session, revoked } = room;
    const [loaded, setLoaded] = useState<{ threadId: string; detail: ForumThreadDetail; }>();
    const [offlineThreadId, setOfflineThreadId] = useState<string>();
    const [error, setError] = useState<{ threadId: string; message: string; }>();
    const [reply, setReply] = useState("");
    const [busy, setBusy] = useState(false);
    const replyAttempt = useRef<{ key: string; nonce: string } | undefined>(undefined);
    const updateAttempt = useRef<{ key: string; nonce: string } | undefined>(undefined);
    const reload = useRef<(failedOnly?: boolean) => void>(() => {});
    const page = useRef<HTMLElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const focusReply = () => page.current?.querySelector<HTMLElement>(".ic-forum-composer textarea")?.focus();
    useLayoutEffect(() => focusHeading(heading.current), []);
    // Sending disables the form, which drops focus.
    const wasSending = useRef(false);
    useLayoutEffect(() => {
        if (wasSending.current && !busy && document.activeElement === document.body) focusReply();
        if (!busy) wasSending.current = false;
    }, [busy]);
    const detail = loaded?.threadId === thread.id ? loaded.detail : undefined;
    const offline = offlineThreadId === thread.id;
    const errorMessage = error?.threadId === thread.id ? error.message : undefined;
    const canModerate = !!ForumApi && canSend === true && channel.canModerate === true && !!session;
    const canReply = !!session && !!ForumApi && canSend === true && channel.canPost === true &&
        !thread.locked && !thread.archived;
    useEffect(() => {
        let latest = 0, stopped = false, failed = false;
        async function load() {
            if (!ForumApi || !session) return;
            const generation = ++latest;
            failed = false;
            setOfflineThreadId(undefined);
            try {
                const result = await ForumApi.forumThread(address, origin, id, channel.id, thread.id, session.visit);
                if (stopped || generation !== latest) return;
                if (result === "revoked") return revoked();
                const parsed = parseForumThreadDetail(result);
                setLoaded({ threadId: thread.id, detail: parsed });
                setOfflineThreadId(undefined);
                onUpdated(parsed.thread);
            } catch (err) {
                if (stopped || generation !== latest) return;
                if (err instanceof ForbiddenResponse || err instanceof UnauthorizedResponse) return revoked();
                failed = true;
                setOfflineThreadId(thread.id);
            }
        }
        reload.current = failedOnly => { if (!failedOnly || failed) void load(); };
        void load();
        return () => { stopped = true; reload.current = () => {}; };
    }, [address, origin, id, channel.id, thread.id, session, revoked]);
    useEffect(() => {
        threadReload.current = failedOnly => reload.current(failedOnly);
        return () => { threadReload.current = () => {}; };
    }, [threadReload]);
    async function sendReply(event: React.FormEvent) {
        event.preventDefault();
        if (!canReply || busy) return;
        const text = reply;
        if (!text.trim()) return;
        const attempt = replyAttempt.current;
        const nonce = attempt?.key === text ? attempt.nonce : crypto.randomUUID();
        replyAttempt.current = { key: text, nonce };
        wasSending.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const result = await ForumApi!.forumReply(address, origin, id, channel.id, thread.id,
                { nonce, content: text }, session!.visit);
            if (session && result.message.authorId !== session.memberId) {
                session.disconnect();
                throw new Error("Unexpected sender");
            }
            replyAttempt.current = undefined;
            setReply("");
            reload.current();
        } catch (err) {
            if (err instanceof UnauthorizedResponse) return revoked();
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
            const result = await ForumApi!.forumUpdate(address, origin, id, channel.id, thread.id, body, session!.visit);
            updateAttempt.current = undefined;
            onUpdated(result.thread);
            reload.current();
        } catch (err) {
            if (err instanceof UnauthorizedResponse) return revoked();
            session?.check();
            setError({ threadId: thread.id, message: err instanceof Error ? err.message : "Update failed" });
            reload.current();
        } finally {
            setBusy(false);
        }
    }
    const shown = detail?.thread ?? thread;
    const tagName = (id: string) => tags.find(tag => tag.id === id)?.name ?? id;
    return <main className="ic-forum" ref={page} aria-label={shown.title + " (thread)"}>
        <div className="ic-forum-toolbar">
            <Button size="small" variant="secondary" onClick={onBack}>Back to threads</Button>
            <h2 className="ic-ellipsis" ref={heading}>{shown.title}</h2>
        </div>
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
        {offline && <div className="ic-status" role="alert">Can’t refresh this thread. <Button size="small" onClick={() => reload.current()}>Retry</Button></div>}
        {errorMessage && <div className="ic-status" role="alert">{errorMessage}</div>}
        {detail ? <RowList id="intercord-thread" label={"Messages in " + shown.title} className="ic-forum-messages"
            onNavigateNextAtEnd={focusReply}>
            {detail.messages.map(message => <ThreadMessage key={message.id} message={message}
                author={forumMemberName(members, message.authorId)} />)}
        </RowList> : !!session && !!ForumApi && !offline && !errorMessage &&
            <div className="ic-loading" role="status">Loading thread…</div>}
        {canReply ? <form className="ic-forum-composer" onSubmit={sendReply}>
            <textarea aria-label="Reply to thread" value={reply} rows={2} maxLength={2000}
                onChange={event => setReply(event.target.value)} disabled={busy} />
            <Button size="small" disabled={busy || !reply.trim()} type="submit">Reply</Button>
        </form> : session && <div className="ic-status">
            {shown.locked ? "This thread is locked." : shown.archived ? "This thread is archived." : "You don’t have permission to reply."}
        </div>}
    </main>;
}
