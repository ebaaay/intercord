import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import type { ReactNode } from "react";

import { ChannelView, useChannelRecord } from "./ChannelView";
import type { Reads } from "./memberReads";
import { MemberList } from "./MemberList";
import { forumMemberName, neutralName } from "./memberProfile";
import { mentionNames } from "./mentions";
import type { MessageQuery } from "./MemberRoles";
import { attachmentApi } from "./api";
import { canPost, type Message } from "./chat";
import type { LoadAttachment } from "./picture";
import { handleSearchKey } from "./messageKeys";
import { changeDraft, hasReplyTarget, type Draft, type DraftChange } from "./draft";
import { Header, TextIcon, MembersIcon, chat, search } from "./discordParts";
import { discordText } from "./discordText";
import type { Room } from "./room";
import { useHistory } from "./history";
import { Announcements } from "./Announcements";
import { focusHeading } from "./rowFocus";
import { Transcript } from "./Transcript";
import { useMemberSearch } from "./SearchPanel";
import { Composer } from "./Composer";
import type { MessageThreads } from "./MessageThread";
import { usePins } from "./PinsPopout";
import { useReactionDetails } from "./ReactionsDialog";

const AnnouncementsIcon = findExportedComponentLazy("AnnouncementsIcon");
const SearchIcon = findExportedComponentLazy("MagnifyingGlassIcon");

export interface ConversationProps {
    markRead: Reads["markRead"]; arrived?: Reads["arrived"]; newAfter?: Reads["newAfter"];
    room: Room; draft: Draft; update: (change: DraftChange) => void; expanded: boolean; toggle: () => void;
    restoreAdmissionFocus?: (title: HTMLElement | null) => void;
    // The button for the threads of the channel.
    threads?: ReactNode;
    messageThreads?: MessageThreads;
}

export function Conversation({ threads, messageThreads, markRead, arrived, newAfter, room: visited, draft, update, expanded, toggle, restoreAdmissionFocus }: ConversationProps) {
    const { memberMentions, members, roles } = visited.server, self = visited.session?.memberId;
    const names = useMemo(() => memberMentions && mentionNames({ members, roles }, self, visited.emoji), [!!memberMentions, members, roles, self, visited.emoji]);
    const room = { ...visited, names };
    const { channel, server, ids } = room;
    const record = useChannelRecord(channel, ids);
    const { messages, offline, send, refresh, edit, remove, react, vote, endPoll, createPoll, canPoll, addRefused, older, loadOlder, holdRows, authors = [], canManage, pinState, changeOf, reactors, removeReactions } = useHistory(room);
    const titleText = useRef<HTMLElement>(null);
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    const historyAlert = useRef<HTMLDivElement | null>(null);
    const retryFocusScope = useRef<string | undefined>(undefined);
    const scope = JSON.stringify([room.address, server.origin, server.id, channel.id, channel.discordId,
        room.session?.visit, room.session?.memberId]);
    const attachments = attachmentApi;
    const loadAttachment: LoadAttachment | undefined = room.session && server.messageAttachments && attachments ? async id => {
        try {
            const result = await attachments.attachmentGet(room.address, server.origin, server.id, id, room.session?.visit);
            if (result.channelId !== channel.id) throw new Error("Attachment is in a different channel");
            return result;
        } catch (error) {
            room.session?.check();
            throw error;
        }
    } : undefined;
    const bindHistoryAlert = useMemo(() => (node: HTMLDivElement | null) => {
        // Capture ownership while the old Retry is still attached.
        retryFocusScope.current = !node && historyAlert.current?.contains(document.activeElement) ? scope : undefined;
        historyAlert.current = node;
    }, [scope]);
    // Departed authors appear only for rendering this page, never in the roster.
    const people = useMemo(() => {
        const known = new Set(server.members.map(member => member.id));
        const departed = authors.filter(id => !known.has(id)).map(id => ({
            id, name: neutralName(id), role: "Members", color: ""
        }));
        return departed.length ? [...server.members, ...departed] : server.members;
    }, [server.members, authors]);
    useLayoutEffect(() => {
        const restore = retryFocusScope.current === scope;
        retryFocusScope.current = undefined;
        const title = titleText.current;
        if (!restore || offline || !messages || !title || document.activeElement !== document.body) return;
        focusHeading(title);
    }, [scope, offline, messages]);
    const reply = server.canSend && canPost(channel) ? (message: Message, event?: { shiftKey?: boolean; }) => {
        // A context menu can stay open while delivery settles. With Shift, the author is not mentioned, as in Discord.
        update(current => changeDraft(current, current.text, message, event?.shiftKey === true));
    } : undefined;
    // Members may correct and remove their messages where they may no longer post.
    // Someone who is timed out may only remove them, as in Discord.
    const [query, setFilter] = useState<MessageQuery>("");
    const pins = usePins(room, messages, !offline && pinState?.allowed === true, pinState?.change, refresh, () => setFilter(""));
    const reactions = useReactionDetails({
        messages, members: server.members, managed: canManage && server.timedOutUntil === undefined, changeOf, reactors, remove: removeReactions
    });
    const actions = room.session ? server.memberMessageActions && {
        edit: server.timedOutUntil === undefined ? edit : undefined, holdRows, remove, reply, self: room.session.memberId, removeOthers: canManage, pins: pins.menu,
        polls: server.memberPolls && { vote, end: endPoll, allowed: server.timedOutUntil === undefined },
        threads: messageThreads,
        reactions: server.memberMessageReactions && reactions,
        react: server.memberMessageReactions && {
            set: react, join: server.timedOutUntil === undefined,
            add: server.timedOutUntil === undefined && (channel.canReact ?? !addRefused)
        }
    } : reply && { edit, remove, reply };
    const hostSearch = useMemberSearch(room, messages);
    const find = (next: MessageQuery) => {
        if (!hostSearch.enabled || typeof next === "string") return setFilter(next);
        hostSearch.setInput(`from:"${forumMemberName(people, next.authorId)}"`);
        hostSearch.submit({ author: next.authorId });
    };
    // A member action selects an identity. Only typing starts a free-text search.
    const filter = typeof query === "string" ? query : forumMemberName(people, query.authorId);
    const searchName = discordText("LDZtFO", `Search #${channel.name}`, { name: "#" + channel.name });
    const Icon = channel.type === "announcement" ? AnnouncementsIcon : TextIcon;
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={<>
            {threads}{pins.header}
            <span className="ic-member-toggle">
                <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
                    aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
            </span>
            <label className={classes(search.searchBar, "ic-search")}>
                <input type="search" aria-label={searchName} placeholder={searchName}
                    ref={hostSearch.field}
                    value={hostSearch.enabled ? hostSearch.input : filter}
                    onChange={e => hostSearch.enabled ? hostSearch.setInput(e.target.value) : setFilter(e.target.value)}
                    onKeyDown={e => {
                        if (hostSearch.enabled && e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            e.stopPropagation();
                            hostSearch.submit();
                        } else if (hostSearch.enabled && e.key === "Escape" && hostSearch.panel) {
                            e.preventDefault();
                            e.stopPropagation();
                            hostSearch.close();
                        } else handleSearchKey(e, hostSearch.enabled ? hostSearch.input : filter,
                            hostSearch.enabled ? hostSearch.setInput : setFilter);
                    }} />
                <SearchIcon size="custom" width={16} height={16} color="currentColor" aria-hidden />
            </label>
        </>}>
            <Header.ChannelIcon icon={Icon} />
            <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
            {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
        </Header>;
    return <ChannelView record={record} header={header} members={hostSearch.panel || expanded && <MemberList channel={record} ids={ids} find={find} people={server.members} />}
        chat={<div className={chat.chatContent} role="region" aria-label={channel.name + " (channel)"}>
                {offline && <div ref={bindHistoryAlert} className="ic-status" role="alert">
                    Can’t refresh messages. <Button size="small" onClick={refresh}>Retry</Button>
                </div>}
                {messages ? <Transcript ids={ids} names={names} stickers={room.stickers} markRead={markRead} arrived={arrived}
                    newAfter={newAfter?.channel === channel.id ? newAfter.number : undefined} record={record} find={find} actions={actions} messages={messages} channel={channel}
                    people={people} filter={hostSearch.enabled ? "" : filter} authorId={hostSearch.enabled || typeof query === "string" ? undefined : query.authorId}
                    older={older} loadOlder={loadOlder} loadAttachment={loadAttachment} avatarReceipts={server.memberPins || names ? room.avatarReceipts : undefined} />
                    : <div className="ic-loading" role="status">{!offline && "Loading messages…"}</div>}
                <Composer room={room} polls={room.session && server.memberPolls && { allowed: canPoll, create: createPoll }} messages={messages} people={people} draft={draft} update={update} send={send} stickers={room.stickers}
                    clearSearch={hasReplyTarget(draft, messages) ? () => setFilter("") : undefined}
                    sent={() => setFilter("")} />
                {/* Lab clients share one guest, so another client's posts count as the reader's own. */}
                <Announcements messages={messages} people={people} own={room.session?.memberId ?? "guest"} names={names} />
            </div>} />;
}
