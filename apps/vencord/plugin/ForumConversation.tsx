import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { ScrollerAuto, useCallback, useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { ChannelView, useChannelRecord } from "./ChannelView";
import { MemberList } from "./MemberList";
import { forum as ForumApi } from "./api";
import type { ForumThread, ForumVisibility } from "./forum";
import { UnauthorizedResponse } from "./chat";
import { EmojiText } from "./CustomEmoji";
import { Header, TextIcon, MembersIcon, chat, search } from "./discordParts";
import { AutoModBlock } from "./autoModBlock";
import { limitRules, RateLimitedResponse, unlessLimited, type ActiveLimit } from "./rateLimit";
import { InviteWarning } from "./InviteWarning";
import { RateLimitNotice, useSecondsLeft } from "./RateLimitNotice";
import { TimeoutNotice } from "./TimeoutNotice";
import type { Room } from "./room";
import { useForum } from "./forumList";
import { forumMemberName } from "./memberProfile";
import type { Draft, ForumDraft, ReplyDraft } from "./draft";
import { ForumThreadView } from "./ForumThreadView";
import { RowList, useListItem } from "./listNavigator";

const emptyReply: ReplyDraft = { text: "" };
const emptyForum: ForumDraft = { title: "", tags: [], content: "", visibility: "public", replies: {} };

// Everything of a post that is sent, so without the spaces around the title. The nonce of an attempt belongs to exactly this.
function postKey({ title, tags, content, visibility }: ForumDraft) {
    return JSON.stringify([title.trim(), tags, content, visibility]);
}

function ThreadRow({ id, open, children }: { id: string; open: () => void; children: ReactNode; }) {
    return <li><button {...useListItem(id)} role={undefined} className="ic-forum-thread" onClick={open}>{children}</button></li>;
}

export function ForumConversation({ room: given, expanded, toggle, restoreAdmissionFocus, draft, update }: {
    draft: Draft; update: (change: (draft: Draft) => Draft) => void;
    room: Room; expanded: boolean; toggle: () => void; restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    // The same function on every render, because the readers start again with a new one.
    const onRevoked = useRef(given.revoked);
    onRevoked.current = given.revoked;
    const revoked = useCallback(() => onRevoked.current(), []);
    const room = { ...given, revoked };
    const { channel, server, ids, session } = room;
    const record = useChannelRecord(channel, ids);
    const [tag, setTag] = useState("");
    const [sort, setSort] = useState<"latest" | "created">("latest");
    const [visibility, setVisibility] = useState<ForumVisibility>("public");
    const [archived, setArchived] = useState(false);
    const [openThread, setOpenThread] = useState<ForumThread>();
    // Kept by the community, so that leaving the forum or a thread loses no text.
    const { title, tags, content, visibility: postVisibility, attempt, replies } = draft.forum ?? emptyForum;
    const change = (next: (old: ForumDraft) => Partial<ForumDraft>) => update(current => {
        const old = current.forum ?? emptyForum;
        return { ...current, forum: { ...old, ...next(old) } };
    });
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    // Posts and replies in one forum share the host's allowance.
    const [limited, setLimited] = useState<ActiveLimit>();
    const rules = limitRules(room);
    const waitSeconds = useSecondsLeft(limited, rules);
    const threadReload = useRef<(idle?: boolean) => void>(() => {});
    const config = channel.forum;
    const available = !!session && !!ForumApi;
    const canPost = available && server.canSend === true && channel.canPost === true;
    const canModerate = available && server.canSend === true && channel.canModerate === true;
    const archivedView = archived && canModerate;
    const forum = useForum(room, tag, sort, visibility, archivedView);
    const titleText = useRef<HTMLElement>(null);
    const threads = useRef<HTMLOListElement | null>(null);
    // Going back returns to the thread that was open, as closing a dialog would.
    const closedThread = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        if (openThread || !closedThread.current || !threads.current) return;
        const rows = Array.from(threads.current.querySelectorAll<HTMLElement>(".ic-forum-thread"));
        const index = forum.page?.threads.findIndex(({ thread }) => thread.id === closedThread.current) ?? -1;
        closedThread.current = undefined;
        (rows[index] ?? rows[0])?.focus();
    });
    const reloadRef = useRef(forum.reload);
    reloadRef.current = forum.reload;
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    useEffect(() => {
        if (!canModerate) setArchived(false);
    }, [canModerate]);
    useEffect(() => {
        // The server rejects these tags and the form no longer lets the user clear them.
        const current = config?.tags ?? [];
        setTag(old => current.some(item => item.id === old) ? old : "");
        const usable = (id: string) => current.some(item => item.id === id && (!item.restricted || canModerate));
        if (!tags.every(usable)) change(old => ({ tags: old.tags.filter(usable) }));
    }, [config, canModerate]);
    useEffect(() => {
        if (!room.forumRefresh) return;
        room.forumRefresh.current = idle => {
            // Going back from a thread reads the list anyway.
            if (!idle || !openThread) reloadRef.current.current(idle);
            threadReload.current(idle);
        };
        return () => { if (room.forumRefresh) room.forumRefresh.current = () => {}; };
    }, [room.forumRefresh, !openThread]);
    const required = config?.tags.filter(item => item.required).map(item => item.id) ?? [];
    const missingRequired = required.filter(id => !tags.includes(id));
    function toggleTag(id: string) {
        change(old => ({ tags: old.tags.includes(id) ? old.tags.filter(value => value !== id) : [...old.tags, id] }));
    }
    async function submitPost(event: React.FormEvent) {
        event.preventDefault();
        if (!available || !canPost || busy || waitSeconds) return;
        // Sent without the spaces around it too, because the gateway counts them.
        const postTitle = title.trim();
        if (!postTitle || !content.trim()) { setError("Add a title and starter message."); return; }
        // A field's own maxLength counts an emoji as two or more, and the host does not.
        if (Array.from(postTitle).length > 100) { setError("Use at most 100 characters in the title."); return; }
        if (Array.from(content).length > 2000) { setError("Use at most 2,000 characters in the starter message."); return; }
        if (missingRequired.length) { setError("Select every required tag."); return; }
        const key = postKey(draft.forum ?? emptyForum);
        const nonce = attempt?.key === key ? attempt.nonce : crypto.randomUUID();
        change(() => ({ attempt: { key, nonce } }));
        setBusy(true);
        setError(undefined);
        setLimited(undefined);
        try {
            const result = unlessLimited(await ForumApi!.forumPost(room.address, server.origin, server.id, channel.id,
                { nonce, title: postTitle, tags, content, visibility: postVisibility }, session!.visit));
            if (typeof result === "string") throw new Error("This forum can’t take more threads now.");
            const createdVisibility = postVisibility;
            // The answer can come after leaving, returning and changing any part of the post.
            change(old => old.attempt?.nonce !== nonce ? {} : postKey(old) === key
                ? { ...emptyForum, attempt: undefined, replies: old.replies } : { attempt: undefined });
            if (createdVisibility !== visibility) setVisibility(createdVisibility);
            else reloadRef.current.current();
            setOpenThread(result.thread);
        } catch (err) {
            if (err instanceof AutoModBlock) { change(old => old.attempt?.nonce === nonce ? { attempt: undefined } : {}); setError(err.message); return; }
            if (err instanceof UnauthorizedResponse) return room.revoked();
            if (err instanceof RateLimitedResponse) { setLimited({ ...err.limited, rules }); return; }
            session?.check();
            setError(err instanceof Error ? err.message : "Post failed");
            reloadRef.current.current();
        } finally {
            setBusy(false);
        }
    }
    const people = server.members;
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={<>
            <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
                aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
            <label className={classes(search.searchBar, "ic-search")}>
                <select aria-label="Filter by tag" value={tag} onChange={event => setTag(event.target.value)}>
                    <option value="">All tags</option>
                    {config?.tags.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
            </label>
            <label className={classes(search.searchBar, "ic-search")}>
                <select aria-label="Sort threads" value={sort} onChange={event => setSort(event.target.value as "latest" | "created")}>
                    <option value="latest">Latest activity</option>
                    <option value="created">Newest</option>
                </select>
            </label>
            {available && <label className={classes(search.searchBar, "ic-search")}>
                <select aria-label="Thread visibility" value={visibility}
                    onChange={event => setVisibility(event.target.value as ForumVisibility)}>
                    <option value="public">Public threads</option>
                    <option value="private">Private threads</option>
                </select>
            </label>}
            {canModerate && <label className={classes(search.searchBar, "ic-search")}>
                <select aria-label="Thread view" value={archivedView ? "archived" : "open"}
                    onChange={event => setArchived(event.target.value === "archived")}>
                    <option value="open">Active threads</option>
                    <option value="archived">Archived threads</option>
                </select>
            </label>}
        </>}>
            <Header.ChannelIcon icon={TextIcon} />
            <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
            {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
        </Header>;
    if (openThread) return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={people} />}
        chat={<ForumThreadView key={openThread.id} room={room} thread={openThread} tags={config?.tags ?? []} threadReload={threadReload}
            limited={limited} waitSeconds={waitSeconds} setLimited={limit => setLimited(limit && { ...limit, rules })}
            draft={replies[openThread.id] ?? emptyReply}
            update={next => change(({ replies }) => ({ replies: { ...replies, [openThread.id]: next(replies[openThread.id] ?? emptyReply) } }))}
            onBack={() => { closedThread.current = openThread.id; setOpenThread(undefined); reloadRef.current.current(); }}
            onMissing={focused => {
                if (focused) closedThread.current = openThread.id;
                setOpenThread(undefined);
                // The channel may be gone too, and the directory says so.
                forum.remove(openThread.id);
                room.refreshDirectory.current();
            }}
            onUpdated={updated => setOpenThread(current => current?.id === updated.id ? updated : current)} />} />;
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={people} />}
        chat={<div className={chat.chatContent} role="region" aria-label={channel.name + " (forum)"}>
            <ScrollerAuto className="ic-forum-scroller ic-scroller">
            <div className="ic-forum">
                {config?.guidelines && <p className="ic-forum-guidelines">{config.guidelines}</p>}
                {!available && <div className="ic-status">Sign in as a member to view forum threads.</div>}
                {available && server.timedOutUntil !== undefined && <div className="ic-status"><TimeoutNotice until={server.timedOutUntil} /></div>}
                {available && canPost && !archivedView && <form className="ic-forum-post" onSubmit={submitPost}>
                    <input aria-label="New thread title" placeholder="Thread title" value={title}
                        disabled={busy} onChange={event => {
                            const title = event.target.value;
                            change(() => ({ title }));
                        }} />
                    <div className="ic-forum-tags" role="group" aria-label="Thread tags">
                        {config?.tags.map(item => <label key={item.id}>
                            <input type="checkbox" checked={tags.includes(item.id)} disabled={busy || item.restricted && !canModerate}
                                onChange={() => toggleTag(item.id)} />
                            {item.name}{item.required ? " (required)" : ""}{item.restricted ? " (moderator only)" : ""}
                        </label>)}
                    </div>
                    <div className="ic-forum-tags" role="group" aria-label="Thread visibility">
                        <label>
                            <input type="checkbox" checked={postVisibility === "private"} disabled={busy}
                                onChange={event => {
                                    const visibility = event.target.checked ? "private" : "public";
                                    change(() => ({ visibility }));
                                }} />
                            Private thread (only you and moderators)
                        </label>
                    </div>
                    <textarea aria-label="Starter message" placeholder="Write the first post…" value={content} rows={3}
                        disabled={busy} onChange={event => {
                            const content = event.target.value;
                            change(() => ({ content }));
                        }} />
                    <InviteWarning text={title + "\n" + content} />
                    <RateLimitNotice limit={limited} seconds={waitSeconds} />
                    <Button size="small" disabled={busy || waitSeconds > 0} type="submit">Create post</Button>
                </form>}
                {error && <div className="ic-status" role="alert">{error}</div>}
                {available && forum.offline && <div className="ic-status" role="alert">Can’t refresh forum threads. <Button size="small" onClick={() => reloadRef.current.current()}>Retry</Button></div>}
                {available && forum.loading && !forum.page && <div className="ic-loading" role="status">Loading threads…</div>}
                {forum.page ? <>
                    <RowList id="intercord-threads" label="Threads" className="ic-forum-threads" listRef={threads}>
                        {forum.page.threads.map(({ thread, starter }) => <ThreadRow key={thread.id} id={thread.id} open={() => setOpenThread(thread)}>
                                <span className="ic-forum-title">{thread.pinned && <span role="img" aria-label="Pinned">📌 </span>}{thread.title}</span>
                                <span className="ic-forum-meta">
                                    {thread.tags.map(id => <span className="ic-forum-tag" key={id}>
                                        {config?.tags.find(item => item.id === id)?.name ?? id}
                                    </span>)}
                                    {thread.visibility === "private" && <span className="ic-forum-flag">Private</span>}
                                    {thread.locked && <span className="ic-forum-flag">Locked</span>}
                                    {thread.archived && <span className="ic-forum-flag">Archived</span>}
                                </span>
                                <span className="ic-forum-sub"><bdi>{forumMemberName(people, starter.authorId)}</bdi> · {new Date(starter.createdAt).toLocaleString()}</span>
                                <span className="ic-forum-preview"><EmojiText text={starter.content} view={room.emoji} /></span>
                        </ThreadRow>)}
                    </RowList>
                    {!forum.page.threads.length && <div className="ic-status">{
                        archivedView
                            ? visibility === "private" ? "No archived private threads." : "No archived threads."
                            : visibility === "private" ? "No private threads." : "No threads yet."
                    }</div>}
                    {forum.page.nextCursor && <Button size="small" variant="secondary" disabled={forum.loading || forum.loadingMore}
                        onClick={() => void forum.loadMore()}>{forum.loadingMore ? "Loading…" : "Load more threads"}</Button>}
                </> : null}
            </div>
            </ScrollerAuto>
        </div>} />;
}
