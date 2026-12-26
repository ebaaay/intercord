import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import type { ScrollerBaseRef } from "@vencord/discord-types";
import { AccessibilityStore, LocaleStore, ScrollerAuto, useStateFromStores, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { ComponentProps } from "react";

import type { ViewIds } from "./viewIds";
import type { ChannelRecord } from "./ChannelView";
import { observeReadTail, type useReadState } from "./readState";
import type { FindMessages } from "./MemberRoles";
import type { Channel, Member, Message } from "./chat";
import { DiscordMessage } from "./DiscordMessage";
import { MessageAttachments, type LoadAttachment } from "./MessageAttachments";
import type { Reads } from "./memberReads";
import { matchesSearch } from "./transcriptSearch";
import type { useHistory } from "./history";
import { messageNumber } from "./membershipReadState";

const DateDivider = findComponentByCodeLazy("isBeforeGroup:", "itemId:", 'role:"separator"');
const list = findCssClassesLazy("messagesWrapper", "scrollerContent", "scrollerInner", "scroller", "scrollerSpacer");
const startGroup = findByCodeLazy(".castChannelIdAsMessageId(", ".SUPPRESS_NOTIFICATIONS", ".isCommandType()");

function groupingRecord(message: Message) {
    return {
        id: message.id, timestamp: new Date(message.createdAt), author: { id: message.authorId },
        type: message.replyTo ? 19 : 0, isCommandType: () => false, hasFlag: () => false
    };
}

export function Transcript({ ids, record, messages, channel, people, filter, authorId, actions, find, markRead, arrived, newAfter, older, loadOlder, loadAttachment }: {
    markRead: ReturnType<typeof useReadState>["markRead"];
    arrived?: Reads["arrived"];
    // The last message that was read when the member opened the channel.
    newAfter?: bigint;
    find: FindMessages;
    ids: ViewIds;
    record: ChannelRecord;
    actions: ComponentProps<typeof DiscordMessage>["actions"];
    messages: Message[]; channel: Channel; people: Member[]; filter: string; authorId?: string;
    older: ReturnType<typeof useHistory>["older"]; loadOlder: ReturnType<typeof useHistory>["loadOlder"];
    loadAttachment?: LoadAttachment;
}) {
    const viewport = useRef<ScrollerBaseRef>(null);
    const spacing = useStateFromStores([AccessibilityStore], () => AccessibilityStore.messageGroupSpacing);
    const dateLabel = useMemo(() => new Intl.DateTimeFormat(LocaleStore.locale, { dateStyle: "long" }), []);
    const atEnd = useRef(true);
    const firstRow = useRef<HTMLDivElement>(null);
    const prependAnchor = useRef<{ row: HTMLElement; bottom: number; } | null>(null);
    const [openGallery, setOpenGallery] = useState<string>();
    const authors = useMemo(() => new Map(people.map(m => [m.id, m])), [people]);
    const needle = filter.trim();
    const visible = authorId ? messages.filter(m => m.authorId === authorId)
        : needle ? messages.filter(m => matchesSearch(needle, m.content, authors.get(m.authorId)?.name))
            : messages;

    useLayoutEffect(() => {
        if (openGallery && !visible.some(message => message.id === openGallery)) setOpenGallery(undefined);
    }, [openGallery, visible]);

    useLayoutEffect(() => {
        const anchor = prependAnchor.current;
        if (anchor && older !== "loading") {
            prependAnchor.current = null;
            const scroller = viewport.current;
            if (scroller && anchor.row.isConnected) {
                const delta = anchor.row.getBoundingClientRect().bottom - anchor.bottom;
                scroller.scrollTo({ to: scroller.getDistanceFromTop() + delta, animate: false });
                atEnd.current = scroller.getDistanceFromBottom() < 48;
            }
            return;
        }
        if (atEnd.current) viewport.current?.scrollToBottom({ animate: false });
    }, [messages, needle, authorId, older]);

    const tail = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const latest = messages.at(-1)?.id;
        if (tail.current && latest) return observeReadTail(tail.current, needle, () => markRead(channel.id, latest, messages));
    }, [channel.id, messages, markRead, needle]);

    useLayoutEffect(() => {
        const latest = messages.at(-1)?.id;
        if (document.hidden && latest) arrived?.(channel.id, latest);
    }, [arrived, channel.id, messages]);

    // Search results leave out messages, so a line between them would mislead.
    const firstNew = needle || newAfter === undefined ? undefined
        : visible.find(message => (messageNumber(message.id) ?? 0n) > newAfter)?.id;

    let groupId = "";
    function capturePosition() {
        const row = firstRow.current;
        if (row) prependAnchor.current = { row, bottom: row.getBoundingClientRect().bottom };
    }
    return <div className={classes("ic-history", list.messagesWrapper, "group-spacing-" + spacing)} role="log"
        aria-label={`Messages in ${channel.name}`}>
        <ScrollerAuto className={list.scroller} ref={viewport}
            onScroll={() => atEnd.current = (viewport.current?.getDistanceFromBottom() ?? 0) < 48}>
        <div className={list.scrollerContent}>
        <ol className={list.scrollerInner}>
            {loadOlder && <li className="ic-status">
                <Button size="small" variant="secondary" disabled={older === "loading" || older === "end"}
                    onClick={() => {
                        if (older !== "loading" && older !== "end") loadOlder(capturePosition);
                    }}>
                    {older === "failed" ? "Retry loading older messages" : "Load older messages"}
                </Button>
                <span role="status">{older === "loading" ? "Loading…" : older === "end" ? "Beginning of channel" :
                    older === "failed" ? "Couldn’t load older messages." :
                        older === "restarted" ? "This list started again from the newest messages." : ""}</span>
            </li>}
            {needle && <div className="ic-status" role="status">
                <span>{authorId && <>Messages by <bdi>{filter}</bdi>: </>}{visible.length} of {messages.length} recent messages</span>
            </div>}
            {!needle && !messages.length && <div className="ic-welcome">
                <h2>Welcome to #<bdi>{channel.name}</bdi>!</h2>
                <bdi>{channel.topic || "This is the beginning of the channel."}</bdi>
            </div>}
            {visible.map((message, index) => {
                const before = visible[index - 1];
                const date = new Date(message.createdAt);
                const newDay = !before || date.toDateString() !== new Date(before.createdAt).toDateString();
                const isNew = message.id === firstNew;
                const grouped = !needle && !newDay && !isNew && !message.replyTo && !startGroup(undefined, groupingRecord(before), groupingRecord(message));
                if (!grouped) groupId = message.id;
                const parent = message.replyTo && !message.parentDeleted ? messages.find(m => m.id === message.replyTo) : undefined;
                return <div key={message.id} ref={index === 0 ? firstRow : undefined} id={"ic-post-" + message.id}>
                    {(newDay || isNew) && <DateDivider isBeforeGroup isUnread={isNew}>{newDay ? dateLabel.format(date) : undefined}</DateDivider>}
                    <DiscordMessage ids={ids} channel={record} find={find} actions={actions} message={message}
                        member={authors.get(message.authorId)} groupId={groupId} parent={parent}
                        parentMember={parent && authors.get(parent.authorId)} />
                    {loadAttachment && message.attachments && <MessageAttachments files={message.attachments} load={loadAttachment}
                        galleryOpen={openGallery === message.id}
                        toggleGallery={() => setOpenGallery(open => open === message.id ? undefined : message.id)} />}
                </div>;
            })}
            <div ref={tail} aria-hidden style={{ height: 1, flexShrink: 0 }} />
            <div className={list.scrollerSpacer} />
        </ol>
        </div>
        </ScrollerAuto>
    </div>;
}
