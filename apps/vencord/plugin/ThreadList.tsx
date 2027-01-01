import { Button } from "@components/Button";
import { findExportedComponentLazy } from "@webpack";
import { Popout, ScrollerAuto, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { Header } from "./discordParts";
import { discordText } from "./discordText";
import type { ForumThread, ForumVisibility } from "./forum";
import { useForum } from "./forumList";
import { RowList, useListItem } from "./listNavigator";
import { forumMemberName } from "./memberProfile";
import { escapeFirst } from "./messageKeys";
import { ThreadIcon } from "./MessageThread";
import type { Room } from "./room";
import { useClosing } from "./threadClosing";
import { listed } from "./threadNews";

export const LockIcon = findExportedComponentLazy("LockIcon");

const privateLabel = () => discordText("BTLTAs", "Private");

function Row({ thread, author, isNew, open }: { thread: ForumThread; author: string; isNew: boolean; open: () => void; }) {
    return <li><button {...useListItem(thread.id)} role={undefined} className="ic-thread-row" onClick={open}>
        <span className="ic-thread-title">{isNew && <span className="ic-thread-new" role="img" aria-label="New messages" />}<bdi className="ic-ellipsis">{thread.title}</bdi>
            {thread.visibility === "private" && <LockIcon size="xxs" color="currentColor" aria-label={privateLabel()} />}</span>
        <span className="ic-thread-sub"><bdi>{author}</bdi> · <time dateTime={thread.activityAt}>{new Date(thread.activityAt).toLocaleString()}</time></span>
    </button></li>;
}

const PRIVATE_MS = 5000;

export type Readers = Set<(idle?: boolean) => void>;

function Section({ room, visibility, archived, readers, open, tell }: {
    room: Room; visibility: ForumVisibility; archived: boolean; readers: Readers; open: (thread: ForumThread) => void;
    // How many threads it shows, undefined while it asks, and -1 if nobody answers.
    tell: (section: string, count?: number) => void;
}) {
    const { page, offline, loading, loadingMore, reload, loadMore } = useForum(room, "", "latest", visibility, archived, true);
    const id = visibility + (archived ? "-older" : ""), count = page?.threads.length ?? (offline ? -1 : undefined);
    useLayoutEffect(() => {
        const read = (idle?: boolean) => reload.current(idle);
        readers.add(read);
        return () => { readers.delete(read); };
    }, [readers]);
    useLayoutEffect(() => {
        tell(id, count);
        return () => tell(id);
    }, [count]);
    // Nobody tells a member that they were removed, so an open list asks often. A title must
    // not stay for longer than that.
    const secret = visibility === "private" && !!page?.threads.length;
    useEffect(() => {
        if (!secret) return;
        const timer = setInterval(() => reload.current(true), PRIVATE_MS);
        return () => clearInterval(timer);
    }, [secret]);
    useClosing(page?.threads.map(({ thread }) => thread) ?? [], () => reload.current(true));
    const { readThreads, channel } = room;
    useLayoutEffect(() => {
        // Only a whole list says which threads are not in it.
        if (page && !page.nextCursor && visibility === "private" && !archived) readThreads?.(news => listed(news, channel.id, page.threads.map(({ thread }) => thread.id)));
    }, [page]);
    const label = visibility === "private" ? discordText("CVdeIk", "Private Threads") : discordText("nzn8pk", "Public Threads");
    if (!count && !offline) return null;
    return <section className="ic-thread-section" aria-label={label}>
        <h3>{label}</h3>
        {offline && <div className="ic-status" role="alert">Can’t refresh threads. <Button size="small" onClick={() => reload.current()}>Retry</Button></div>}
        {!!page?.threads.length && <RowList id={"intercord-threads-" + id} label={label} className="ic-thread-rows">
            {page.threads.map(({ thread }) => <Row key={thread.id} thread={thread} author={forumMemberName(room.server.members, thread.authorId)}
                isNew={room.threadNews?.has(thread.id) === true} open={() => open(thread)} />)}
        </RowList>}
        {page?.nextCursor && <Button size="small" variant="secondary" disabled={loading || loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? "Loading…" : "Load more threads"}
        </Button>}
    </section>;
}

function Threads({ room, readers, open, create, close }: {
    room: Room; readers: Readers; open: (thread: ForumThread) => void; create?: () => void; close: () => void;
}) {
    const [counts, setCounts] = useState<Record<string, number | undefined>>({});
    const [older, setOlder] = useState(false);
    // An announcement channel has no private threads.
    const members = room.channel.type === "text";
    const tell = useCallback((section: string, count?: number) => setCounts(old => ({ ...old, [section]: count })), []);
    const heading = useRef<HTMLHeadingElement>(null);
    useLayoutEffect(() => { heading.current?.focus(); }, []);
    // The loaders start again with a new function, so give them the same one each time.
    const revoked = useRef(room.revoked);
    revoked.current = room.revoked;
    const lost = useCallback(() => revoked.current(), []);
    const place = { ...room, revoked: lost };
    const section = (visibility: ForumVisibility, archived = false) => <Section key={visibility + archived} {...{ readers, open, tell, visibility, archived }} room={place} />;
    const shown = (["private", "public"] as const).slice(members ? 0 : 1).flatMap(kind => older ? [counts[kind], counts[`${kind}-older`]] : [counts[kind]]);
    return <section role="dialog" aria-label={discordText("B2panI", "Threads")} className="ic-threads ic-search-results" onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
    }}>
        <header>
            <ThreadIcon size="md" color="currentColor" aria-hidden />
            <h2 ref={heading} tabIndex={-1}>{discordText("E3H5lE", "Threads")}</h2>
            {create && <Button size="small" onClick={create}>{discordText("CumH4u", "Create")}</Button>}
        </header>
        <ScrollerAuto className="ic-threads-list ic-scroller">
            {members && section("private")}{section("public")}
            {older && <>
                <h2 className="ic-thread-older">{discordText("XsgrjS", "Older Threads")}</h2>
                {members && section("private", true)}{section("public", true)}
            </>}
            <p role="status">{shown.includes(undefined) ? "Loading threads…" : shown.every(count => count === 0) && <>
                <strong>{discordText("HgTQ8p", "There are no threads.")}</strong><br />
                {discordText("jmq9GC", "Stay focused on a conversation with a thread - a temporary text channel.")}
            </>}</p>
            {!older && <Button size="small" variant="secondary" onClick={() => setOlder(true)}>{discordText("XsgrjS", "Older Threads")}</Button>}
        </ScrollerAuto>
    </section>;
}

// The button in the channel's header, with Discord's list of threads below it.
export function ThreadsButton({ room, open, create, focused }: {
    room: Room; open: (thread: ForumThread) => void; create?: () => void;
    // Whoever comes back from a thread goes on where they opened it.
    focused: { current: boolean; };
}): ReactNode {
    const anchor = useRef<HTMLSpanElement>(null);
    const [shown, setShown] = useState(false);
    const readers: Readers = useMemo(() => new Set(), []);
    const restore = () => anchor.current?.querySelector<HTMLElement>('button, [role="button"]')?.focus();
    const close = (focus = true) => {
        setShown(false);
        if (focus) restore();
    };
    useLayoutEffect(() => {
        if (focused.current) restore();
        focused.current = false;
    }, []);
    useLayoutEffect(() => shown ? escapeFirst("pins", close) : undefined, [shown]);
    const { forumRefresh } = room;
    useEffect(() => {
        if (!forumRefresh) return;
        forumRefresh.current = idle => readers.forEach(read => read(idle));
        return () => { forumRefresh.current = () => {}; };
    }, [forumRefresh]);
    // Somebody was added or wrote, so an open list is out of date.
    const mine = Array.from(room.threadNews ?? []).filter(([, channel]) => channel === room.channel.id).map(([id]) => id).join();
    useEffect(() => { if (mine) readers.forEach(read => read()); }, [mine]);
    return <span ref={anchor} className={mine ? "ic-thread-news" : undefined}>
        <Header.Icon icon={ThreadIcon} selected={shown} tooltip={discordText("B2panI", "Threads") + (mine ? " (new messages)" : "")} aria-expanded={shown} aria-haspopup="dialog"
            onClick={() => shown ? close() : setShown(true)} />
        {shown && <Popout targetElementRef={anchor} shouldShow position="bottom" align="right" nudgeAlignIntoViewport animation={Popout.Animation.NONE}
            onRequestClose={() => close(false)} renderPopout={() => <Threads {...{ room, readers, open, create }} close={close} />}>{() => null}</Popout>}
    </span>;
}
