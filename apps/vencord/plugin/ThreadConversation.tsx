import { Button } from "@components/Button";
import { findExportedComponentLazy } from "@webpack";
import { Clickable, ContextMenuApi, Menu, Popout, showToast, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { ComponentType, ReactNode } from "react";

import { Announcements } from "./Announcements";
import type { Channel } from "./chat";
import { ChannelView, useChannelRecord } from "./ChannelView";
import { Composer } from "./Composer";
import { chat, Header, MembersIcon, TextIcon } from "./discordParts";
import { discordText } from "./discordText";
import { type Draft, type DraftChange, refusedByHost } from "./draft";
import type { ForumThread } from "./forum";
import { MemberList } from "./MemberList";
import { mentionNames } from "./mentions";
import { limitText, RateLimitedResponse } from "./rateLimit";
import type { Room } from "./room";
import { focusView } from "./rowFocus";
import { ThreadIcon } from "./MessageThread";
import { LockIcon } from "./ThreadList";
import { ThreadMemberList } from "./ThreadMembers";
import { useThreadRemoval } from "./ThreadRemoval";
import { unclearChange, useThreadMembers } from "./threadMemberChanges";
import { closingChoices, hideAfter } from "./threadClosing";
import { mayCloseThread, mayManageThread, mayWriteInThreads } from "./threadRights";
import { useThread, useThreadUpdate } from "./threadView";
import { Transcript } from "./Transcript";

const MoreIcon = findExportedComponentLazy("MoreHorizontalIcon");

export interface ThreadViewProps {
    room: Room; expanded: boolean; toggle: () => void; back: () => void;
    draft: Draft; update: (change: DraftChange) => void;
}

// The parts of a room that a thread shares with its channel. It has no files,
// polls or marks of who is typing.
export function useThreadRoom(room: Room, id: string, name: string, canSend: boolean) {
    const { channel, server, session } = room;
    const { members, roles, memberMentions } = server, self = session?.memberId;
    const names = useMemo(() => memberMentions && mentionNames({ members, roles }, self, room.emoji), [!!memberMentions, members, roles, self, room.emoji]);
    // Writing here is a right of its own, apart from writing in the channel.
    const place: Channel = useMemo(() => ({ ...channel, id, name, topic: "", type: "text", canSend }), [channel, id, name, canSend]);
    const inside: Room = { ...room, names, channel: place, server: { ...server, messageAttachments: undefined, memberTyping: undefined } };
    return { room: inside, record: useChannelRecord(place, room.ids) };
}

export function ThreadHeader({ room, title, icon: Icon, back, expanded, toggle, children }: {
    room: Room; title: string; icon: ComponentType; back: () => void; expanded: boolean; toggle: () => void; children?: ReactNode;
}) {
    const { name } = room.channel;
    return <Header className={chat.title} aria-label={discordText("Pwe8tN", "Thread header")} toolbar={<>
        {children}
        <span className="ic-member-toggle">
            <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
                aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
        </span>
    </>}>
        <Header.ChannelIcon icon={TextIcon} />
        <Clickable className="ic-thread-parent" aria-label={`Back to #${name}`} onClick={back}><bdi className="ic-ellipsis">{name}</bdi></Clickable>
        <span className="ic-thread-caret" aria-hidden>›</span>
        <Header.ChannelIcon icon={Icon} />
        <Header.Title wrapperClassName="ic-channel-title"><bdi className="ic-ellipsis">{title}</bdi></Header.Title>
    </Header>;
}

function ThreadMenu({ label, children }: { label: string; children: ReactNode; }) {
    const [open, setOpen] = useState(false);
    const anchor = useRef<HTMLSpanElement>(null);
    const close = () => {
        setOpen(false);
        anchor.current?.querySelector<HTMLElement>('button, [role="button"]')?.focus();
    };
    return <span ref={anchor}>
        <Header.Icon icon={MoreIcon} selected={open} tooltip={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(shown => !shown)} />
        {open && <Popout targetElementRef={anchor} shouldShow position="bottom" align="right" animation={Popout.Animation.NONE} onRequestClose={() => setOpen(false)}
            renderPopout={() => <Menu.Menu navId="intercord-thread" aria-label={label} onClose={close}>{children}</Menu.Menu>}>{() => null}</Popout>}
    </span>;
}

export function ThreadConversation({ room, opened, expanded, toggle, back, lost, draft, update }: ThreadViewProps & { opened: ForumThread; lost: () => void; }) {
    const { server, session, ids } = room, self = session?.memberId;
    const { thread, messages, offline, older, loadOlder, send, reload, reads, changed } = useThread(room, opened, lost);
    const { list, change, leave } = useThreadMembers(room, thread, reads, lost);
    useThreadRemoval(room, list, change);
    const { room: place, record } = useThreadRoom(room, "thread:" + thread.id, thread.title, mayWriteInThreads(server, room.channel));
    const save = useThreadUpdate(room, thread);
    const manage = mayManageThread(server, room.channel, self, thread, list);
    const inside = !!list?.members.some(({ id }) => id === self);
    const close = mayCloseThread(server, self, thread, manage);
    const page = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => focusView(page.current?.closest<HTMLElement>(".ic-community") ?? null), []);
    // A menu is outside the view, and its Copy Text still has a message of the thread.
    useLayoutEffect(() => () => ContextMenuApi.closeContextMenu(), []);

    function apply(changes: Parameters<typeof save>[0]) {
        save(changes, changed).catch(error => {
            session?.check();
            showToast({ variant: "critical", text: error instanceof RateLimitedResponse ? limitText(error)
                : refusedByHost(error) ? "You don’t have permission to do this here." : "Couldn’t confirm the change. Check the thread and try again." });
            void reload();
        });
    }
    function out() {
        leave().then(problem => {
            if (problem) showToast({ variant: "critical", text: problem });
        }, error => {
            session?.check();
            showToast({ variant: "critical", text: unclearChange(error) });
        });
    }
    const note = thread.locked ? thread.archived ? discordText("rEeodK", "This thread has been closed and locked. Only moderators can reopen it.")
        : discordText("V/JF2N", "This thread has been locked. Only moderators can send messages.")
        : thread.archived && discordText("6Qn11G", "This thread is archived. You can send a message to unarchive it.");
    const header = <ThreadHeader room={room} title={thread.title} icon={thread.visibility === "private" ? LockIcon : ThreadIcon} {...{ back, expanded, toggle }}>
        {(manage || close || inside) && <ThreadMenu label={discordText("1NBjqb", "Thread Actions")}>
            {inside && <Menu.MenuGroup><Menu.MenuItem id="leave-thread" label={discordText("fa/84m", "Leave Thread")} action={out} /></Menu.MenuGroup>}
            {(manage || close) && <Menu.MenuGroup>
                {close && <Menu.MenuItem id="archive-thread" label={thread.archived ? discordText("S9E4G7", "Open Thread") : discordText("wiIevd", "Close Thread")}
                    action={() => apply({ archived: !thread.archived })} />}
                {manage && <Menu.MenuItem id="lock-thread" label={thread.locked ? discordText("jeyb/W", "Unlock Thread") : discordText("HoCqm8", "Lock Thread")}
                    action={() => apply({ locked: !thread.locked })} />}
                {manage && thread.invitable !== undefined && <Menu.MenuCheckboxItem id="toggle-thread-invitable" label={discordText("s2rpNf", "Anyone can invite")}
                    checked={thread.invitable} action={() => apply({ invitable: !thread.invitable })} />}
                {close && server.threadAutoArchive && <Menu.MenuItem id="thread-auto-archive" label={hideAfter()}>
                    {closingChoices().map(({ value, label }) => <Menu.MenuRadioItem key={value} id={`thread-auto-archive-${value}`} group="thread-auto-archive"
                        label={label} checked={thread.autoArchive === value} action={() => { if (thread.autoArchive !== value) apply({ autoArchive: value }); }} />)}
                </Menu.MenuItem>}
            </Menu.MenuGroup>}
        </ThreadMenu>}
    </ThreadHeader>;
    return <ChannelView record={record} header={header} members={expanded && (thread.visibility === "private" ? <ThreadMemberList room={room} record={record} list={list} change={change} />
        : <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />)}
        chat={<div className={chat.chatContent} role="region" ref={page} aria-label={thread.title + " (thread)"}>
            {offline && <div className="ic-status" role="alert">Can’t refresh this thread. <Button size="small" onClick={() => void reload()}>Retry</Button></div>}
            {messages ? <Transcript thread ids={ids} names={place.names} markRead={() => {}} record={record} find={() => {}} actions={undefined} messages={messages}
                channel={place.channel} people={server.members} filter="" older={older} loadOlder={loadOlder} />
                : <div className="ic-loading" role="status">{!offline && "Loading thread…"}</div>}
            <div className="ic-status ic-thread-note" role="status">{note}</div>
            {!thread.locked && <Composer room={place} place={`"${thread.title}"`} messages={messages} people={server.members}
                draft={draft} update={update} send={send} sent={() => {}} />}
            <Announcements messages={messages} people={server.members} own={self ?? "guest"} names={place.names} />
        </div>} />;
}
