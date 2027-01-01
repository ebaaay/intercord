import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import type { ScrollerBaseRef } from "@vencord/discord-types";
import { AccessibilityStore, LocaleStore, ScrollerAuto, useStateFromStores, useLayoutEffect, useMemo, useRef } from "@webpack/common";
import type { ComponentProps } from "react";

import type { ViewIds } from "./viewIds";
import type { ChannelRecord } from "./ChannelView";
import { observeReadTail, unattended } from "./readState";
import type { FindMessages } from "./MemberRoles";
import type { Channel, Member, Message } from "./chat";
import { DiscordMessage } from "./DiscordMessage";
import { RowNavigatorProvider, useRowNavigator } from "./listNavigator";
import { createRowMemory, focusComposer, limitTabStops } from "./rowFocus";
import { LinkCards } from "./LinkCard";
import type { StickerView } from "./emojiList";
import { stickerNames } from "./expressions";
import { MessageStickers } from "./Stickers";
import { PollCard } from "./PollCard";
import { Reactions } from "./Reactions";
import { ThreadCard } from "./MessageThread";
import { MessageAttachments } from "./MessageAttachments";
import type { LoadAttachment } from "./picture";
import type { Reads } from "./memberReads";
import { messageNumber } from "./membershipReadState";
import type { Names } from "./mentions";
import { matchesSearch } from "./transcriptSearch";
import type { useHistory } from "./history";

const DateDivider = findComponentByCodeLazy("isBeforeGroup:", "itemId:", 'role:"separator"');
const list = findCssClassesLazy("messagesWrapper", "scrollerContent", "scrollerInner", "scroller", "scrollerSpacer");
const startGroup = findByCodeLazy(".castChannelIdAsMessageId(", ".SUPPRESS_NOTIFICATIONS", ".isCommandType()");

function groupingRecord(message: Message) {
    return {
        id: message.id, timestamp: new Date(message.createdAt), author: { id: message.authorId },
        type: message.replyTo ? 19 : 0, isCommandType: () => false, hasFlag: () => false
    };
}

export function Transcript({ ids, record, messages, channel, people, filter, authorId, actions, find, markRead, arrived, newAfter, older, loadOlder, loadAttachment, avatarReceipts, names, stickers, thread }: {
    // These are the messages of a thread and not of the channel itself.
    thread?: boolean;
    names?: Names;
    stickers?: StickerView;
    markRead: Reads["markRead"];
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
    avatarReceipts?: Set<string>;
}) {
    const viewport = useRef<ScrollerBaseRef>(null);
    const spacing = useStateFromStores([AccessibilityStore], () => AccessibilityStore.messageGroupSpacing);
    const dateLabel = useMemo(() => new Intl.DateTimeFormat(LocaleStore.locale, { dateStyle: "long" }), []);
    const atEnd = useRef(true);
    const firstRow = useRef<HTMLLIElement>(null);
    const prependAnchor = useRef<{ row: HTMLElement; bottom: number; } | null>(null);
    const authors = useMemo(() => new Map(people.map(m => [m.id, m])), [people]);
    const needle = filter.trim();
    const visible = authorId ? messages.filter(m => m.authorId === authorId)
        : needle ? messages.filter(m => matchesSearch(needle, m.content, m.stickers && stickerNames(m.stickers), authors.get(m.authorId)?.name))
            : messages;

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

    const rows = useRef<HTMLOListElement | null>(null);
    const memory = useMemo(createRowMemory, []);
    const navigator = useRowNavigator({
        id: "intercord-messages", scroller: viewport,
        // Discord's list also continues into the message box.
        onNavigateNextAtEnd: () => { focusComposer(rows.current); }
    });
    function limitTabs() {
        if (rows.current) limitTabStops(rows.current, entry.current !== null);
    }
    // Pressing Shift changes every toolbar at once. One pass covers them all.
    const limiting = useRef(false);
    function limitTabsSoon() {
        if (limiting.current) return;
        limiting.current = true;
        Promise.resolve().then(() => {
            limiting.current = false;
            limitTabs();
        });
    }
    // Where Tab enters the list: at the row in use, at the newest message, or, after
    // scrolling away from both, at a row that Discord picks from those in view.
    const newest = visible.at(-1)?.id;
    const entry = useRef<string | null | undefined>(undefined);
    function enterAt(id: string | null) {
        if (entry.current === id) return;
        entry.current = id;
        navigator.setFocus(id && "ic-message-" + ids.message(record.id, id));
        limitTabs();
    }
    useLayoutEffect(() => {
        if (newest && atEnd.current && !memory.used()) enterAt(newest);
    }, [newest]);
    function scrolled() {
        atEnd.current = (viewport.current?.getDistanceFromBottom() ?? 0) < 48;
        if (rows.current?.contains(document.activeElement)) return;
        enterAt(atEnd.current && newest ? newest : null);
    }
    useLayoutEffect(() => {
        memory.restore(rows.current);
        limitTabs();
    });

    const tail = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const latest = messages.at(-1)?.id;
        if (tail.current && latest) return observeReadTail(tail.current, needle, () => markRead(channel.id, latest, messages), !!arrived);
    }, [channel.id, messages, markRead, needle, arrived]);

    useLayoutEffect(() => {
        const latest = messages.at(-1)?.id;
        if (arrived && latest && unattended()) arrived(channel.id, latest);
    }, [arrived, channel.id, messages]);

    // Search results leave out messages, so a line between them would mislead.
    const firstNew = needle || authorId || newAfter === undefined ? undefined
        : visible.find(message => (messageNumber(message.id) ?? 0n) > newAfter)?.id;

    let groupId = "";
    function capturePosition() {
        const row = firstRow.current;
        if (row) prependAnchor.current = { row, bottom: row.getBoundingClientRect().bottom };
    }
    return <div className={classes("ic-history", list.messagesWrapper, "group-spacing-" + spacing)} role="log" aria-live="off"
        aria-label={`Messages in ${channel.name}`}>
        <ScrollerAuto className={classes(list.scroller, "ic-scroller")} ref={viewport}
            onScroll={scrolled}>
        <div className={list.scrollerContent}>
        <div className={list.scrollerInner}>
            {loadOlder && <div className="ic-status">
                <Button size="small" variant="secondary" aria-disabled={older === "loading" || older === "end"}
                    onClick={() => {
                        if (older !== "loading" && older !== "end") loadOlder(capturePosition);
                    }}>
                    {older === "failed" ? "Retry loading older messages" : "Load older messages"}
                </Button>
                <span role="status">{older === "loading" ? "Loading…" : older === "end" ? thread ? "Beginning of thread" : "Beginning of channel" :
                    older === "failed" ? "Couldn’t load older messages." :
                        older === "restarted" ? "This list started again from the newest messages." : ""}</span>
            </div>}
            {needle && <div className="ic-status" role="status">
                <span>{authorId && <>Messages by <bdi>{filter}</bdi>: </>}{visible.length} of {messages.length} recent messages</span>
            </div>}
            {!needle && !messages.length && <div className="ic-welcome">
                <h2>Welcome to #<bdi>{channel.name}</bdi>!</h2>
                <bdi>{channel.topic || "This is the beginning of the channel."}</bdi>
            </div>}
            <RowNavigatorProvider navigator={navigator}>
            <ol className="ic-rows" aria-label={`Messages in ${channel.name}`} tabIndex={visible.length ? navigator.containerProps.tabIndex : undefined}
                onKeyDown={navigator.containerProps.onKeyDown}
                ref={(node: HTMLOListElement | null) => { rows.current = navigator.containerProps.ref.current = node; }}
                onFocusCapture={e => {
                    memory.focused(e.currentTarget, e.target);
                    entry.current = undefined;
                    limitTabStops(e.currentTarget);
                }}
                onBlurCapture={e => memory.left(e.currentTarget, e.relatedTarget)}>
            {visible.map((message, index) => {
                const before = visible[index - 1];
                const date = new Date(message.createdAt);
                const newDay = !before || date.toDateString() !== new Date(before.createdAt).toDateString();
                const isNew = message.id === firstNew;
                const grouped = !needle && !newDay && !isNew && !message.replyTo && !startGroup(undefined, groupingRecord(before), groupingRecord(message));
                if (!grouped) groupId = message.id;
                const parent = message.replyTo && !message.parentDeleted ? messages.find(m => m.id === message.replyTo) : undefined;
                const attachmentsId = message.poll ? "ic-poll-" + message.id : loadAttachment && message.attachments ? "ic-attachments-" + message.id : undefined;
                const stickersId = stickers && message.stickers && "ic-stickers-" + message.id;
                return <li key={message.id} ref={index === 0 ? firstRow : undefined} id={"ic-post-" + message.id}>
                    {(newDay || isNew) && <DateDivider isBeforeGroup isUnread={isNew}>{newDay ? dateLabel.format(date) : undefined}</DateDivider>}
                    <DiscordMessage ids={ids} names={names} channel={record} find={find} actions={actions} message={message}
                        member={authors.get(message.authorId)} avatarReceipts={avatarReceipts} groupId={groupId} parent={parent} stickers={stickers}
                        attachmentsId={[attachmentsId, stickersId].filter(Boolean).join(" ") || undefined}
                        limitTabs={limitTabsSoon} restoreFocus={() => memory.afterDialog(rows.current)}
                        parentMember={parent && authors.get(parent.authorId)} />
                    {loadAttachment && message.attachments && <MessageAttachments id={attachmentsId} files={message.attachments} load={loadAttachment}
                        limitTabs={limitTabsSoon} />}
                    {/* Discord has the card between the files and the stickers. */}
                    {message.embeds && <LinkCards cards={message.embeds} channel={channel.id} message={message.id} pictures={names?.emoji?.pictures}
                        limitTabs={limitTabsSoon} />}
                    {stickers && message.stickers && <MessageStickers id={stickersId} stickers={message.stickers} view={stickers}
                        alone={!message.content && !message.editedAt && !message.attachments} />}
                    {message.poll && <PollCard id={attachmentsId} message={message} poll={message.poll} polling={actions?.polls} limitTabs={limitTabsSoon} />}
                    {message.reactions && <Reactions message={message} reacting={actions?.react} limitTabs={limitTabsSoon} />}
                    {message.thread && actions?.threads && <ThreadCard thread={message.thread} open={actions.threads.open} />}
                </li>;
            })}
            </ol>
            </RowNavigatorProvider>
            <div ref={tail} aria-hidden style={{ height: 1, flexShrink: 0 }} />
            <div className={list.scrollerSpacer} />
        </div>
        </div>
        </ScrollerAuto>
    </div>;
}
