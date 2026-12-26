import "./community.css";

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy, findByPropsLazy } from "@webpack";
import type { ScrollerBaseRef } from "@vencord/discord-types";
import { getIntlMessageFromHash as label } from "@utils/discord";
import { AccessibilityStore, Clickable, i18n, LocaleStore, openModal, ReactDOM, ScrollerAuto, useStateFromStores, Tooltip, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import { createViewIds, type ViewIds } from "./viewIds";
import { ChannelView, useChannelRecord, type ChannelRecord } from "./ChannelView";
import { observeReadTail, trackLastChannel, useReadState } from "./readState";
import { MemberList } from "./MemberList";
import type { FindMessages, MessageQuery } from "./MemberRoles";
import { GuildSidebar } from "./GuildSidebar";
import { GuildChannels } from "./GuildChannels";
import { ServerHeader } from "./ServerHeader";
import type { ComponentProps, KeyboardEvent, MouseEvent } from "react";

import { api as Native, attachmentApi, directoryLive, forum as ForumApi, live, type OwnershipState } from "./api";
import type { MemberVisit } from "./Membership";
import { canPost, type Channel, type Member, type Message } from "./chat";
import { parseForumList, parseForumThreadDetail, type ForumPage, type ForumTag, type ForumThread, type ForumThreadDetail, type ForumVisibility } from "./forum";
import { ForbiddenResponse, UnauthorizedResponse } from "./chat";
import { DiscordMessage } from "./DiscordMessage";
import { MessageAttachments, type LoadAttachment } from "./MessageAttachments";
import { DEFAULT_ATTACHMENT_LIMITS, readAttachmentFile, uploadName } from "./attachment";
import { ReplyBar } from "./replyBar";
import { handleSearchKey, handleSubmitKey } from "./messageKeys";
import { matchesSearch } from "./transcriptSearch";
import {
    changeDraft, changeDraftAttachments, channelDraftKey, deliverDraft, hasReplyTarget, syncChannelDrafts, updateChannelDraft,
    uploadDraftAttachments, type ChannelDrafts, type Draft, type DraftAttachment, type DraftChange, type SendDraft
} from "./draft";
import { createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, mergeHistoryPages, refreshHistory } from "./historySync";
import { createDirectoryRefresh, reconcileDirectory } from "./directoryRefresh";
import { ChannelSettings } from "./ChannelSettings";

const Header = findByCodeLazy("toolbarClassName:", "disableFocusRingScope:", "keepToastsBelow:");
const TextIcon = findExportedComponentLazy("TextIcon");
const AnnouncementsIcon = findExportedComponentLazy("AnnouncementsIcon");
const MembersIcon = findExportedComponentLazy("GroupIcon");
const SearchIcon = findExportedComponentLazy("MagnifyingGlassIcon");
const SendIcon = findExportedComponentLazy("SendMessageIcon");
const TextArea = findComponentByCodeLazy("editorClassName", "CHANNEL_TEXT_AREA");
const inputTypes = findByPropsLazy("GENERIC_RICH_TEXTAREA", "USER_PROFILE_REPLY");
const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

const chat = findCssClassesLazy("chat", "chatContent", "content", "title");
const search = findCssClassesLazy("search", "searchBar", "focused", "open");
const DateDivider = findComponentByCodeLazy("isBeforeGroup:", "itemId:", 'role:"separator"');
const list = findCssClassesLazy("messagesWrapper", "scrollerContent", "scrollerInner", "scroller", "scrollerSpacer");
const replyBar = findCssClassesLazy("clipContainer", "container", "replyBar", "text", "replyLabel", "actions");
const CloseIcon = findExportedComponentLazy("CircleXIcon");
const startGroup = findByCodeLazy(".castChannelIdAsMessageId(", ".SUPPRESS_NOTIFICATIONS", ".isCommandType()");
const input = findCssClassesLazy("channelTextArea", "scrollableContainer", "themedBackground");

interface Props {
    address: string;
    accountId: string;
    session?: MemberVisit;
    reads: Map<string, ReturnType<typeof useReadState>>;
    sidebar: HTMLElement;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
}

type Directory = Awaited<ReturnType<typeof Native.community>>;
type OwnershipSummary = Pick<OwnershipState, "owner" | "revision">;
type OwnershipView = OwnershipSummary & { targets?: OwnershipState["targets"]; };
type Room = {
    ids: ViewIds; address: string; server: Directory; channel: Channel; session?: MemberVisit; ownership?: OwnershipView;
    ownershipChanged?: () => void;
    revoked: () => void; refreshDirectory: React.MutableRefObject<() => void>;
    forumRefresh?: React.MutableRefObject<(failedOnly?: boolean) => void>;
    attachmentReceipts?: WeakMap<DraftAttachment, string>;
    beginDelete: ReturnType<typeof useReadState>["beginDelete"];
};

// The recipient-facing view never carries candidate targets. The native bridge
// already removes them for non-owners; keep them out of this UI state as well.
export function ownershipSummary(state: OwnershipState | undefined): OwnershipSummary | undefined {
    return state && { owner: state.owner, revision: state.revision };
}

export function ownershipView(state: OwnershipState | undefined, memberId: string | undefined): OwnershipView | undefined {
    if (!state) return undefined;
    const summary = ownershipSummary(state);
    if (!summary) return undefined;
    return state.owner === memberId ? { ...summary, targets: state.targets } : summary;
}

async function loadDirectory(address: string, session?: MemberVisit) {
    try {
        const data = session ? await Native.community(address, session.visit) : await Native.community(address);
        if (data.memberId !== session?.memberId || session && (data.domain !== session.domain ||
            data.id !== session.id || data.origin !== session.origin || !data.members.some(m => m.id === session.memberId))) {
            session?.disconnect();
            throw new Error("Community session changed");
        }
        return data;
    } catch (error) {
        session?.check();
        throw error;
    }
}

function navigateChannels(event: KeyboardEvent<HTMLElement>) {
    const { key, currentTarget, target } = event;
    if (event.defaultPrevented || event.nativeEvent.isComposing || !["ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
    const items = Array.from(currentTarget.querySelectorAll<HTMLElement>('button, [role="button"]'));
    const position = items.indexOf(target as HTMLElement);
    if (position < 0) return;
    const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : position + (key === "ArrowUp" ? -1 : 1);
    event.preventDefault();
    event.stopPropagation();
    items.at(next % items.length)?.focus();
}

function useHistory({ address, server: { origin, id, liveDelivery, members }, session, channel, revoked, refreshDirectory,
    attachmentReceipts, beginDelete }: Room) {
    const [messages, setMessages] = useState<Message[]>();
    const [offline, setOffline] = useState(false);
    const [older, setOlder] = useState<"idle" | "loading" | "failed" | "end">("idle");
    const [pageAuthors, setPageAuthors] = useState<string[]>([]);
    const requestOlder = useRef<(cursor: string | undefined, capture: () => void) => void>(() => {});
    const sync = useMemo(createHistorySync, []);
    const expanded = useRef(false);
    const viewOpen = useRef(false);
    const pollNow = useRef<() => void>(() => {});
    const memberMode = useRef(false);
    const pageCursor = useRef<string | null | undefined>(undefined);
    const people = useRef(members);
    people.current = members;
    const loaded = useRef<Message[] | undefined>(undefined);
    loaded.current = messages;
    function rememberAuthors(authors: string[]) {
        if (!authors.length) return;
        setPageAuthors(old => {
            const known = new Set(old);
            const next = [...old];
            for (const id of authors) if (!known.has(id)) {
                known.add(id);
                next.push(id);
            }
            return next.length === old.length ? old : next;
        });
    }
    const onRevoked = useRef(revoked);
    onRevoked.current = revoked;
    useLayoutEffect(() => {
        viewOpen.current = true;
        return () => { viewOpen.current = false; };
    }, []);
    useEffect(() => {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        let busy = false;
        let queued = false;
        let streaming = !session && !!live && !!liveDelivery;
        const key = crypto.randomUUID();
        function revoke() {
            viewOpen.current = false;
            stopped = true;
            clearTimeout(timer);
            sync.invalidate();
            setMessages(undefined);
            setOffline(true);
            if (streaming) live?.unwatch(key).catch(() => {});
            streaming = false;
            onRevoked.current();
        }
        async function subscribe() {
            if (!live || !streaming) return;
            try {
                let notice = await live.watch(key, address, origin, id, channel.id);
                while (!stopped && notice !== "closed") {
                    if (notice === "revoked") return revoke();
                    if (notice === "resync") refreshDirectory.current();
                    if (notice !== "idle") poll();
                    notice = await live.nextUpdate(key);
                }
            } catch {
                // Keep history available if the native bridge is unavailable.
            } finally {
                streaming = false;
                if (!stopped) {
                    live.unwatch(key).catch(() => {});
                    poll();
                }
            }
        }
        async function poll() {
            clearTimeout(timer);
            if (document.hidden || stopped) return;
            if (busy) {
                queued = true;
                return;
            }
            busy = true;
            queued = false;
            let success = false;
            try {
                const accept = sync.beginRead();
                const result = await Native.history(address, origin, id, channel.id, session?.visit);
                if (stopped) return;
                if (result === "revoked") return revoke();
                if (!accept()) {
                    queued = true;
                    return;
                }
                const page = Array.isArray(result) ? result : result.messages;
                // A second member can join and post between directory polls. Don't
                // render their message against a roster that can't identify them.
                // Member history pages carry authoritative per-page authors instead.
                if (session && Array.isArray(result) && page.some(m => !people.current.some(person => person.id === m.authorId))) {
                    refreshDirectory.current();
                    return;
                }
                let resetMemberHistory = false;
                if (!Array.isArray(result)) {
                    memberMode.current = true;
                    rememberAuthors(result.authors);
                    // A complete page, or a refreshed page beyond the cached sequence
                    // frontier, cannot be merged without hiding an unrecoverable gap.
                    // Reset to the refreshed page and keep its cursor usable.
                    resetMemberHistory = result.nextCursor === null ||
                        memberHistoryRefreshHasGap(loaded.current ?? [], page);
                    if (!expanded.current || resetMemberHistory) {
                        pageCursor.current = result.nextCursor;
                        if (expanded.current) setOlder(result.nextCursor === null ? "end" : "idle");
                    }
                }
                // The server returns a complete recent page, including edits and deletions.
                const keepOlder = expanded.current && !resetMemberHistory &&
                    (Array.isArray(result) || result.nextCursor !== null);
                setMessages(old => refreshHistory(old, page, keepOlder));
                setOffline(false);
                success = true;
            } catch {
                if (!stopped) {
                    session?.check();
                    setOffline(true);
                }
            } finally {
                busy = false;
                if (!stopped && (queued || !streaming || !success)) timer = setTimeout(poll, queued ? 50 : 4000);
            }
        }
        let loading = false;
        setOlder(status => status === "loading" ? "idle" : status);
        requestOlder.current = async (cursor, capture) => {
            const member = memberMode.current;
            if (loading || stopped || !viewOpen.current || (member ? cursor === undefined : !channel.discordId)) return;
            loading = true;
            expanded.current = true;
            setOlder("loading");
            const accept = sync.beginPrepend();
            const failOlder = () => {
                // A newer member-page read may have replaced the cursor or reached
                // the beginning while this older request was in flight.
                if (member && pageCursor.current !== cursor) return;
                setOlder("failed");
            };
            try {
                const result = await Native.history(address, origin, id, channel.id, session?.visit, cursor);
                if (stopped || !viewOpen.current) return;
                if (result === "revoked") return revoke();
                const page = Array.isArray(result) ? result : result.messages;
                if (session && Array.isArray(result) && page.some(m => !people.current.some(person => person.id === m.authorId))) {
                    refreshDirectory.current();
                    failOlder();
                    return;
                }
                if (!accept()) {
                    failOlder();
                    return;
                }
                capture();
                if (!Array.isArray(result)) {
                    rememberAuthors(result.authors);
                    pageCursor.current = result.nextCursor;
                }
                if (page.length) setMessages(old => old?.length ? mergeHistoryPages(page, old) : old);
                setOlder(Array.isArray(result) ? page.length < 50 ? "end" : "idle" : result.nextCursor === null ? "end" : "idle");
            } catch {
                if (!stopped) {
                    session?.check();
                    failOlder();
                }
            } finally {
                loading = false;
            }
        };
        pollNow.current = poll;
        poll();
        subscribe();
        document.addEventListener("visibilitychange", poll);
        return () => {
            stopped = true;
            sync.invalidate();
            pollNow.current = () => {};
            if (streaming) live?.unwatch(key).catch(() => {});
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", poll);
        };
    }, [address, origin, id, channel.id, sync, liveDelivery?.version, refreshDirectory, session]);

    const before = channel.discordId && messages?.[0]?.discordId;
    const frontier = pageCursor.current;
    const memberEnd = frontier === null && expanded.current && older === "end";
    const loadOlder = messages && (
        memberMode.current
            ? (typeof frontier === "string" || memberEnd)
            : before && (messages.length >= 50 || expanded.current)
    ) ? (capture: () => void) => requestOlder.current(memberMode.current ? frontier ?? undefined : before, capture) : undefined;

    // Reuse the current poll queue and live subscription for reconciliation.
    function refresh() {
        pollNow.current();
    }
    function send({ text, reply, failedNonce, attachments }: Draft, nonce: string) {
        return sync.write(
            async () => {
                let saved: Message;
                if (attachments?.length) {
                    if (!attachmentApi || !session || !attachmentReceipts) throw new Error("Member visit required");
                    const files = await uploadDraftAttachments(attachments, attachmentReceipts, () => viewOpen.current, async ({ file, nonce: uploadNonce }) => {
                        const data = await readAttachmentFile(file);
                        if (!viewOpen.current) throw new Error("Channel view is closed");
                        const uploaded = await attachmentApi.attachmentUpload(address, origin, id, channel.id, {
                            data, nonce: uploadNonce, filename: uploadName(file.name), contentType: file.type || "application/octet-stream"
                        }, session.visit);
                        return uploaded.id;
                    });
                    if (!viewOpen.current) throw new Error("Channel view is closed");
                    saved = await attachmentApi.send(address, origin, id, channel.id, text.trim() ? text : "", nonce,
                        undefined, undefined, session.visit, files);
                } else {
                    saved = await Native.send(address, origin, id, channel.id, text, nonce, reply?.id, reply?.discordId, session?.visit);
                }
                if (session && saved.authorId !== session.memberId) {
                    session.disconnect();
                    throw new Error("Unexpected sender");
                }
                return saved;
            },
            saved => {
                // The member cursor resumes below the first row of the last page.
                // Dropping that row here would leave a gap after loading more.
                const keepOlder = expanded.current || memberMode.current;
                setMessages((old = []) => old.some(m => m.id === saved.id) ? old : [...old, saved].slice(keepOlder ? 0 : -50));
            },
            refresh, !!failedNonce
        ).catch(error => {
            session?.check();
            throw error;
        });
    }
    function edit(message: Message, content: string) {
        return sync.write(
            () => Native.edit(address, origin, id, channel.id, message.id, content, message.discordId, session?.visit),
            saved => setMessages(old => old?.map(m => m.id === saved.id ? { ...saved, discordId: m.discordId } : m)),
            refresh
        );
    }
    async function remove(message: Message) {
        const confirmDeleted = beginDelete(channel.id, message.id);
        await sync.write(
            () => Native.remove(address, origin, id, channel.id, message.id, message.discordId, session?.visit),
            deleted => setMessages(old => old?.filter(m => m.id !== deleted.id).map(m =>
                m.replyTo === deleted.id ? { ...m, parentDeleted: true } : m)),
            refresh
        );
        // A faster history poll can suppress the page update, not the verified deletion.
        confirmDeleted();
    }
    return {
        messages, offline, refresh, older, loadOlder, authors: pageAuthors,
        send: guardHistoryWrite(viewOpen, send),
        edit: guardHistoryWrite(viewOpen, edit),
        remove: guardHistoryWrite(viewOpen, remove)
    };
}

function groupingRecord(message: Message) {
    return {
        id: message.id, timestamp: new Date(message.createdAt), author: { id: message.authorId },
        type: message.replyTo ? 19 : 0, isCommandType: () => false, hasFlag: () => false
    };
}

function Transcript({ ids, record, messages, channel, people, filter, authorId, actions, find, markRead, older, loadOlder, loadAttachment }: {
    markRead: ReturnType<typeof useReadState>["markRead"];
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
                        if (older === "idle" || older === "failed") loadOlder(capturePosition);
                    }}>
                    {older === "failed" ? "Retry loading older messages" : "Load older messages"}
                </Button>
                <span role="status">{older === "loading" ? "Loading…" : older === "end" ? "Beginning of channel" :
                    older === "failed" ? "Couldn’t load older messages." : ""}</span>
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
                const grouped = !needle && !newDay && !message.replyTo && !startGroup(undefined, groupingRecord(before), groupingRecord(message));
                if (!grouped) groupId = message.id;
                const parent = message.replyTo && !message.parentDeleted ? messages.find(m => m.id === message.replyTo) : undefined;
                return <div key={message.id} ref={index === 0 ? firstRow : undefined} id={"ic-post-" + message.id}>
                    {newDay && <DateDivider isBeforeGroup>{dateLabel.format(date)}</DateDivider>}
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

function DiscordComposer({ name, audience, draft, change, submit }: {
    name: string; audience: string; draft: Draft; change: (text: string) => void; submit: () => Promise<boolean>;
}) {
    // Use Discord's form editor. Never mount a Discord channel send action, uploads or commands.
    const channel = useMemo(() => makeChannel({ id: "0", type: 1 }), []);
    const type = useMemo(() => ({
        ...inputTypes.GENERIC_RICH_TEXTAREA,
        submit: { clearOnSubmit: true, useDisabledStylesOnSubmit: true },
        disableAutoFocus: true
    }), []);
    return <TextArea className="ic-native-editor" channel={channel} type={type}
        placeholder={`Message #${name}`} accessibilityLabel={`Message #${name} ${audience}`}
        maxCharacterCount={2000} textValue={draft.text}
        onChange={(_rich: unknown, text: string) => { if (typeof text === "string" && !draft.sending) change(text); }}
        onSubmit={async () => ({ shouldClear: await submit(), shouldRefocus: true })} />;
}

function Composer({ room, people, draft, update, send, sent, clearSearch }: {
    clearSearch?: () => void;
    people: Member[]; room: Room; draft: Draft; update: (change: DraftChange) => void; send: SendDraft; sent: () => void;
}) {
    const { channel, server, session, ownership, ownershipChanged } = room;
    const sender = session?.memberLabel ?? "Lab guest";
    const audience = session ? "as " + sender : "publicly as Lab guest";
    const { text, failedNonce, reply } = draft;
    const sending = !!draft.sending;
    const [consentPanel, setConsentPanel] = useState(false);
    const [consentState, setConsentState] = useState<"confirm" | "submitting" | "failed" | "recorded">("confirm");
    const [consentRevision, setConsentRevision] = useState(-1);
    const consentBusy = useRef(false);
    const consentMounted = useRef(true);
    const consentAvailable = !!session && !!ownership && ownership.owner !== session.memberId;
    useEffect(() => () => { consentMounted.current = false; }, []);
    const [transferOpen, setTransferOpen] = useState(false);
    const [transferTarget, setTransferTarget] = useState("");
    const [transferState, setTransferState] = useState<"confirm" | "submitting" | "failed">("confirm");
    const transferBusy = useRef(false);
    const transferMounted = useRef(true);
    useEffect(() => () => { transferMounted.current = false; }, []);
    const ownerId = session?.memberId;
    const authoritativeTargets = !!ownership && ownership.owner === ownerId && Array.isArray(ownership.targets)
        ? ownership.targets : [];
    const transferable = server.members.filter(member => member.id !== ownerId &&
        authoritativeTargets.some(target => target.member === member.id));
    const transferCandidate = transferable.find(member => member.id === transferTarget);
    const canTransfer = !!session?.transfer && !!ownership && ownership.owner === ownerId &&
        !!transferCandidate && transferState === "confirm" && !transferBusy.current && !sending;
    useEffect(() => {
        if (reply) footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    }, [reply]);
    const editor = useRef<HTMLTextAreaElement>(null);
    const footer = useRef<HTMLElement>(null);
    const [sentCount, setSentCount] = useState(0);
    const [fileError, setFileError] = useState(false);
    const picker = useRef<HTMLInputElement>(null);
    const previous = useRef({ sending, sentCount });
    const busy = useRef(false);
    useLayoutEffect(() => {
        // Delivery can settle before the native editor remounts. Restore focus
        // on either transition, unless the user has moved elsewhere.
        const restore = previous.current.sending || previous.current.sentCount !== sentCount;
        previous.current = { sending, sentCount };
        if (document.activeElement !== document.body && !footer.current?.contains(document.activeElement)) return;
        if (sending) footer.current?.focus({ preventScroll: true });
        else if (restore) footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    }, [sending, sentCount]);
    const canSend = server.canSend && canPost(channel);
    const attachmentLimits = canSend && session && server.messageAttachments && attachmentApi && channel.canSend === true
        ? server.attachmentLimits ?? DEFAULT_ATTACHMENT_LIMITS : undefined;
    const files = draft.attachments ?? [];
    const fileSizeLimit = attachmentLimits?.maxFileBytes;
    const fileSizeLabel = fileSizeLimit === undefined ? undefined : fileSizeLimit % (1024 * 1024) === 0
        ? `${fileSizeLimit / (1024 * 1024)} MiB` : `${fileSizeLimit.toLocaleString()} bytes`;
    const exceedsFileSize = (file: File) => file.size < 1 || (fileSizeLimit !== undefined && file.size > fileSizeLimit);
    const draftExceedsLimits = !!attachmentLimits &&
        (files.length > attachmentLimits.maxFilesPerMessage || files.some(({ file }) => exceedsFileSize(file)));
    const remaining = 2000 - Array.from(text).length;
    const ready = canSend && (files.length ? !!attachmentLimits && (!draftExceedsLimits || !!failedNonce) : !!text.trim()) &&
        remaining >= 0 && !sending;
    async function submit() {
        if (!ready || busy.current) return false;
        busy.current = true;
        setFileError(false);
        try {
            if (!await deliverDraft(draft, update, send)) return false;
            sent();
            // The native Slate instance retains its internal document after an external send.
            setSentCount(count => count + 1);
            return true;
        } finally {
            busy.current = false;
        }
    }

    function cancelReply() {
        if (busy.current || sending) return;
        update(changeDraft(draft, text));
        footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    }

    function openTransfer() {
        if (!ownership || ownership.owner !== ownerId || !transferable.length || transferBusy.current || sending) return;
        setTransferTarget("");
        setTransferState("confirm");
        setTransferOpen(true);
    }

    function closeTransfer() {
        if (transferBusy.current || transferState === "submitting") return;
        const refresh = transferState === "failed";
        setTransferOpen(false);
        setTransferTarget("");
        setTransferState("confirm");
        if (refresh) ownershipChanged?.();
    }

    async function confirmTransfer() {
        if (transferBusy.current || !canTransfer || !session || !transferCandidate) return;
        const target = transferCandidate.id;
        // The ref blocks a second click before React publishes the busy state.
        transferBusy.current = true;
        setTransferState("submitting");
        try {
            await session.transfer(target);
            if (!transferMounted.current) return;
            transferBusy.current = false;
            setTransferOpen(false);
            setTransferTarget("");
            setTransferState("confirm");
            ownershipChanged?.();
        } catch {
            // A denied, stale or uncertain transfer is terminal for this
            // confirmation. Reopening reads ownership again; never retry silently.
            transferBusy.current = false;
            if (transferMounted.current) setTransferState("failed");
        }
    }

    function openConsent() {
        if (!consentAvailable || consentBusy.current || sending) return;
        setConsentState("confirm");
        setConsentPanel(true);
    }

    function closeConsent() {
        if (consentBusy.current || consentState === "submitting") return;
        setConsentPanel(false);
    }

    async function recordConsent() {
        if (!consentAvailable || !session || consentBusy.current || sending || consentState !== "confirm") return;
        // The ref blocks a second click before React publishes the busy state.
        consentBusy.current = true;
        setConsentState("submitting");
        try {
            const { revision } = await session.consentOwnership();
            if (!consentMounted.current) return;
            setConsentRevision(revision);
            setConsentState("recorded");
        } catch {
            // A stale or denied response is terminal for this confirmation.
            // The user must explicitly reopen the action; never retry silently.
            if (!consentMounted.current) return;
            setConsentState("failed");
        } finally {
            consentBusy.current = false;
        }
    }
    const author = reply && people.find(m => m.id === reply.authorId);
    function jump(event?: MouseEvent) {
        // Follow a keyboard jump unless focus moved while clearing a search.
        const trigger = event?.detail === 0 ? event.currentTarget : null;
        const scroll = () => {
            const row = footer.current?.closest(".ic-community")?.querySelector("#ic-post-" + reply?.id);
            row?.scrollIntoView({ block: "center" });
            if (row && trigger && row.ownerDocument.activeElement === trigger)
                row.querySelector<HTMLElement>('[role="article"]')?.focus({ preventScroll: true });
            return !!row;
        };
        if (!scroll() && clearSearch) {
            clearSearch();
            requestAnimationFrame(scroll);
        }
    }
    const fallback = () => <div className={replyBar.clipContainer}>
        <div className={replyBar.container}>
            <div className={replyBar.replyBar}>
                <Clickable className={classes(replyBar.text, replyBar.replyLabel)} onClick={jump}>
                    {i18n.intl.formatToPlainString(i18n.t.EpJL4E, { username: author?.name ?? "Unknown" })}
                </Clickable>
                <Clickable className={replyBar.actions} aria-label={label("jSnJGT")} onClick={cancelReply}>
                    <CloseIcon size="sm" color="currentColor" />
                </Clickable>
            </div>
        </div>
    </div>;
    return <footer className="ic-composer" ref={footer} tabIndex={-1} aria-busy={sending || consentState === "submitting" || transferState === "submitting"} onKeyDownCapture={e => {
        if (e.key === "Escape" && transferOpen && transferState !== "submitting" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            closeTransfer();
            return;
        }
        if (e.key === "Escape" && consentPanel && consentState !== "submitting" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            closeConsent();
            return;
        }
        if (e.key === "Escape" && (reply || sending) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            cancelReply();
        }
    }}>
        {canSend && reply && <ErrorBoundary fallback={fallback}>
            {ReplyBar ? <ReplyBar name={author?.name ?? "Unknown"} color={author?.color} jump={jump} cancel={cancelReply} /> : fallback()}
        </ErrorBoundary>}
        {canSend && failedNonce && !sending && <div className="ic-status" role="alert">
            Couldn’t confirm delivery. <Button size="small" onClick={submit} disabled={!ready}>Retry</Button>
        </div>}
        {attachmentLimits && <div className="ic-attachment-controls">
            <input hidden type="file" multiple ref={picker} onChange={event => {
                const selected = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (busy.current || !selected.length) return;
                if (files.length + selected.length > attachmentLimits.maxFilesPerMessage ||
                    selected.some(exceedsFileSize)) {
                    setFileError(true);
                    return;
                }
                setFileError(false);
                const additions = selected.map(file => ({ file, nonce: crypto.randomUUID() }));
                update(current => changeDraftAttachments(current, [...(current.attachments ?? []), ...additions]));
            }} />
            <Button size="small" variant="secondary" disabled={sending || files.length >= attachmentLimits.maxFilesPerMessage}
                onClick={() => picker.current?.click()}>Attach files</Button>
            {files.length > 0 && <Button size="small" disabled={!ready} onClick={submit}>Send with attachments</Button>}
            {(fileError || draftExceedsLimits) && <span role="alert">
                Choose up to {attachmentLimits.maxFilesPerMessage} nonempty {attachmentLimits.maxFilesPerMessage === 1 ? "file" : "files"},
                each no larger than {fileSizeLabel}.
            </span>}
            {files.length > 0 && <ul className="ic-attachment-list" aria-label="Selected attachments">
                {files.map(({ file, nonce }) => <li key={nonce}>
                    <bdi>{file.name}</bdi>
                    <Button size="small" variant="secondary" disabled={sending} aria-label={`Remove ${file.name}`} onClick={() => {
                        setFileError(false);
                        update(current => changeDraftAttachments(current, (current.attachments ?? []).filter(item => item.nonce !== nonce)));
                    }}>Remove</Button>
                </li>)}
            </ul>}
        </div>}
        {canSend && <ErrorBoundary key={sentCount} fallback={() => null} onError={() => update(current => ({ ...current, plain: true }))}>
            {!draft.plain && <div inert={sending}>
                <DiscordComposer name={channel.name} audience={audience} draft={draft} change={text => update(changeDraft(draft, text, reply))}
                    submit={submit} />
            </div>}
        </ErrorBoundary>}
        {(!canSend || draft.plain) && <div className={input.channelTextArea}>
            <div className={classes("ic-editor", input.themedBackground, input.scrollableContainer)}>
                {canSend ? <>
                    <textarea ref={editor} rows={1} placeholder={`Message #${channel.name}`} value={text}
                        aria-label={`Message #${channel.name} ${audience}`} readOnly={sending}
                        onChange={e => update(changeDraft(draft, e.target.value, reply))}
                        onKeyDown={e => {
                            handleSubmitKey(e, submit);
                            if (e.key !== "Escape") e.stopPropagation();
                        }} />
                    <Tooltip text="Send message">
                        {props => <Button {...props} variant="none" size="iconOnly" aria-label="Send message"
                            disabled={!ready} onClick={() => { editor.current?.focus(); submit(); }}>
                            <SendIcon color="currentColor" aria-hidden />
                        </Button>}
                    </Tooltip>
                </> : <span>{server.canSend ? "You don’t have permission to send messages in this channel." : "This community is read-only."}</span>}
            </div>
        </div>}
        {consentAvailable && consentPanel && <div className="ic-consent" role="dialog" aria-label="Ownership consent">
            {consentState === "failed" ? <>
                <p role="alert">Couldn’t record ownership consent. Ownership may have changed or the request was denied. No automatic retry was made.</p>
                <div className="ic-consent-buttons">
                    <Button size="small" variant="secondary" onClick={closeConsent}>Close</Button>
                </div>
            </> : consentState === "recorded" ? <>
                <p role="status">Ownership consent recorded for the current ownership revision. The owner may now transfer ownership to you.</p>
                <div className="ic-consent-buttons">
                    <Button size="small" variant="secondary" onClick={closeConsent}>Close</Button>
                </div>
            </> : <>
                <p>Allow the current owner of <bdi>{server.name}</bdi> to transfer ownership to you? This records your consent for the current ownership revision. It does not transfer ownership now.</p>
                <div className="ic-consent-buttons">
                    <Button size="small" disabled={consentState === "submitting"} onClick={() => { void recordConsent(); }}>
                        {consentState === "submitting" ? "Recording consent" : "Record consent"}
                    </Button>
                    <Button size="small" variant="secondary" disabled={consentState === "submitting"} onClick={closeConsent}>Cancel</Button>
                </div>
            </>}
        </div>}
        {transferOpen && ownership?.owner === ownerId && <div className="ic-transfer" role="dialog" aria-label="Transfer ownership">
            {transferState === "failed" ? <>
                <p role="alert">Couldn't complete the ownership transfer. Ownership or the recipient's consent may have changed, or the request was denied. No automatic retry was made.</p>
                <div className="ic-transfer-buttons">
                    <Button size="small" variant="secondary" onClick={closeTransfer}>Close</Button>
                </div>
            </> : <>
                <p>Transfer ownership of <bdi>{server.name}</bdi> to the selected member? This takes effect immediately, and you will remain a member without owner-only controls.</p>
                <label>New owner
                    <select value={transferTarget} onChange={e => setTransferTarget(e.target.value)}
                        disabled={transferState === "submitting" || !transferable.length}>
                        <option value="">Select a member</option>
                        {transferable.map(member => <option key={member.id} value={member.id}><bdi>{member.name}</bdi></option>)}
                    </select>
                </label>
                <div className="ic-transfer-buttons">
                    <Button size="small" disabled={!canTransfer} onClick={() => { void confirmTransfer(); }}>
                        {transferState === "submitting" ? "Transferring" : "Confirm transfer"}
                    </Button>
                    <Button size="small" variant="secondary" disabled={transferState === "submitting"} onClick={closeTransfer}>Cancel</Button>
                </div>
            </>}
        </div>}
        {(canSend || session) && <div className="ic-identity">
            <span>{sending ? "Sending" : session ? "Signed in" : "Posting"}{!session && " publicly"} as <strong><bdi>{sender}</bdi></strong> · <bdi>{server.origin}</bdi></span>
            {remaining < 100 && <span role="status">{remaining}</span>}
            {session && consentAvailable && ownership.revision > consentRevision && <Button size="small" variant="secondary" disabled={sending}
                onClick={openConsent}>Consent to ownership</Button>}
            {session?.transfer && ownership?.owner === ownerId && <Button size="small" variant="secondary" disabled={sending || !transferable.length}
                onClick={openTransfer}>Transfer ownership</Button>}
            {session && <Button size="small" variant="secondary" disabled={sending} onClick={session.signOut}>Sign out</Button>}
            {session && <Button size="small" variant="secondary" disabled={sending} onClick={session.leave}>Leave community</Button>}
        </div>}
    </footer>;
}

function Conversation({ markRead, room, draft, update, expanded, toggle, restoreAdmissionFocus }: {
    markRead: ReturnType<typeof useReadState>["markRead"];
    room: Room; draft: Draft; update: (change: DraftChange) => void; expanded: boolean; toggle: () => void;
    restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    const { channel, server, ids } = room;
    const record = useChannelRecord(channel, ids);
    const { messages, offline, send, refresh, edit, remove, older, loadOlder, authors = [] } = useHistory(room);
    const titleText = useRef<HTMLElement>(null);
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    const historyAlert = useRef<HTMLDivElement | null>(null);
    const retryFocusScope = useRef<string | undefined>(undefined);
    const scope = JSON.stringify([room.address, server.origin, server.id, channel.id, channel.discordId,
        room.session?.visit, room.session?.memberId]);
    const loadAttachment: LoadAttachment | undefined = room.session && server.messageAttachments && attachmentApi ? async id => {
        try {
            const result = await attachmentApi.attachmentGet(room.address, server.origin, server.id, id, room.session?.visit);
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
            id, name: "Member " + id.slice(2, 10), role: "Members", color: "#C0C5CE"
        }));
        return departed.length ? [...server.members, ...departed] : server.members;
    }, [server.members, authors]);
    useLayoutEffect(() => {
        const restore = retryFocusScope.current === scope;
        retryFocusScope.current = undefined;
        const title = titleText.current;
        if (!restore || offline || !messages || !title || document.activeElement !== document.body) return;
        const heading = title.closest<HTMLElement>('h1,h2,h3,h4,h5,h6,[role="heading"]');
        if (!heading) return;
        if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
    }, [scope, offline, messages]);
    const actions = !room.session && server.canSend && canPost(channel) ? {
        edit, remove, reply: (message: Message) => {
            // A context menu can stay open while delivery settles.
            update(current => changeDraft(current, current.text, message));
        }
    } : undefined;
    const [query, setFilter] = useState<MessageQuery>("");
    // A member action selects an identity. Only typing starts a free-text search.
    const filter = typeof query === "string" ? query : people.find(m => m.id === query.authorId)?.name ?? "Unknown member";
    const Icon = channel.type === "announcement" ? AnnouncementsIcon : TextIcon;
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={<>
            <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
                aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
            <label className={classes(search.searchBar, "ic-search")}>
                <input type="search" aria-label="Search recent messages" placeholder={`Search #${channel.name}`}
                    value={filter} onChange={e => setFilter(e.target.value)}
                    onKeyDown={e => handleSearchKey(e, filter, setFilter)} />
                <SearchIcon size="custom" width={16} height={16} color="currentColor" aria-hidden />
            </label>
        </>}>
            <Header.ChannelIcon icon={Icon} />
            <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
            {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
        </Header>;
    return <ChannelView record={record} header={header} members={expanded && <MemberList channel={record} ids={ids} find={setFilter} people={server.members} />}
        chat={<main className={chat.chatContent}>
                {offline && <div ref={bindHistoryAlert} className="ic-status" role="alert">
                    Can’t refresh messages. <Button size="small" onClick={refresh}>Retry</Button>
                </div>}
                {messages ? <Transcript ids={ids} markRead={markRead} record={record} find={setFilter} actions={actions} messages={messages} channel={channel}
                    people={people} filter={filter} authorId={typeof query === "string" ? undefined : query.authorId}
                    older={older} loadOlder={loadOlder} loadAttachment={loadAttachment} />
                    : <div className="ic-loading" role="status">{!offline && "Loading messages…"}</div>}
                <Composer room={room} people={people} draft={draft} update={update} send={send}
                    clearSearch={hasReplyTarget(draft, messages) ? () => setFilter("") : undefined}
                    sent={() => setFilter("")} />
            </main>} />;
}

function forumMemberName(members: Member[], id: string) {
    return members.find(member => member.id === id)?.name ?? "Member " + id.slice(2, 10);
}

function VoiceConversation({ room, expanded, toggle, restoreAdmissionFocus }: {
    room: Room;
    expanded: boolean;
    toggle: () => void;
    restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    const { channel, server, ids } = room;
    const record = useChannelRecord(channel, ids);
    const titleText = useRef<HTMLElement>(null);
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={
        <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
            aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
    }>
        <Header.ChannelIcon icon={TextIcon} />
        <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
        {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
    </Header>;
    const admission = channel.canConnect === true
        ? channel.canSpeak === true ? "You can join and publish audio when voice transport is available."
            : "You can join and listen when voice transport is available."
        : "You do not have permission to join this voice room.";
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />}
        chat={<main className={chat.chatContent}><div className="ic-status" role="status">{admission} Voice transport is not connected in this client yet.</div></main>} />;
}

function useForum(room: Room, tag: string, sort: "latest" | "created", visibility: ForumVisibility, archived: boolean) {
    const { address, server: { origin, id }, channel, session, revoked } = room;
    const currentTag = tag || undefined;
    const queryKey = JSON.stringify([address, origin, id, channel.id, currentTag ?? null, sort, archived, visibility]);
    const available = !!ForumApi && !!session;
    const [state, setState] = useState<{ key: string; status: "loading" | "ready" | "offline"; page?: ForumPage; }>();
    const [loadingMore, setLoadingMore] = useState(false);
    const loadingMoreRef = useRef(false);
    const reload = useRef<(failedOnly?: boolean) => void>(() => {});
    const requestGeneration = useRef(0);

    useEffect(() => {
        let stopped = false, failed = false;
        async function load() {
            if (!ForumApi || !session) return;
            const generation = ++requestGeneration.current;
            failed = false;
            loadingMoreRef.current = false;
            setLoadingMore(false);
            // Keep the current list visible while the same query is read again.
            const keepPage = (status: "loading" | "offline") => setState(old => ({
                key: queryKey, status, page: old?.key === queryKey ? old.page : undefined
            }));
            keepPage("loading");
            try {
                const result = await ForumApi.forumList(address, origin, id, channel.id, session.visit,
                    { ...currentTag && { tag: currentTag }, sort, ...archived && { archived: true }, visibility });
                if (stopped || generation !== requestGeneration.current) return;
                if (result === "revoked") return revoked();
                setState({ key: queryKey, status: "ready", page: parseForumList(result) });
            } catch (error) {
                if (stopped || generation !== requestGeneration.current) return;
                if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) return revoked();
                failed = true;
                keepPage("offline");
            }
        }
        reload.current = failedOnly => { if (!failedOnly || failed) void load(); };
        void load();
        return () => {
            stopped = true;
            requestGeneration.current++;
            loadingMoreRef.current = false;
            reload.current = () => {};
        };
    }, [address, origin, id, channel.id, currentTag, sort, visibility, archived, session, revoked, queryKey]);

    const active = state?.key === queryKey ? state : undefined;
    const page = available ? active?.page : undefined;
    const offline = available && active?.status === "offline";
    const loading = available && (!active || active.status === "loading");

    async function loadMore() {
        if (!available || !page?.nextCursor || loading || loadingMoreRef.current) return;
        const generation = requestGeneration.current;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        try {
            const result = await ForumApi!.forumList(address, origin, id, channel.id, session!.visit,
                { ...currentTag && { tag: currentTag }, sort, ...archived && { archived: true }, visibility, cursor: page.nextCursor });
            if (generation !== requestGeneration.current) return;
            if (result === "revoked") return revoked();
            const parsed = parseForumList(result);
            const existing = new Set(page.threads.map(({ thread }) => thread.id));
            if (parsed.threads.some(({ thread }) => existing.has(thread.id))) {
                throw new Error("Duplicate forum thread");
            }
            setState({ key: queryKey, status: "ready", page: {
                threads: [...page.threads, ...parsed.threads], nextCursor: parsed.nextCursor
            } });
        } catch (error) {
            if (generation !== requestGeneration.current) return;
            if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) return revoked();
            setState({ key: queryKey, status: "offline", page });
        } finally {
            if (generation === requestGeneration.current) {
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
        }
    }
    return { page, offline, loading, loadingMore, reload, loadMore };
}

function ForumThreadView({ room, thread, tags, onBack, onUpdated, threadReload }: {
    room: Room; thread: ForumThread; tags: ForumTag[]; onBack: () => void; onUpdated: (thread: ForumThread) => void;
    threadReload: React.MutableRefObject<(failedOnly?: boolean) => void>;
}) {
    const { address, server: { origin, id, members, canSend }, channel, session, revoked } = room;
    const [loaded, setLoaded] = useState<{ threadId: string; detail: ForumThreadDetail; }>();
    const [offlineThreadId, setOfflineThreadId] = useState<string>();
    const [error, setError] = useState<{ threadId: string; message: string; }>();
    const [reply, setReply] = useState("");
    const [busy, setBusy] = useState(false);
    const replyAttempt = useRef<{ key: string; nonce: string }>();
    const updateAttempt = useRef<{ key: string; nonce: string }>();
    const reload = useRef<(failedOnly?: boolean) => void>(() => {});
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
        setBusy(true);
        setError(undefined);
        try {
            const result = await ForumApi!.forumReply(address, origin, id, channel.id, thread.id,
                { nonce, content: text }, session!.visit);
            if (result === "revoked") return revoked();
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
            if (result === "revoked") return revoked();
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
    return <main className="ic-forum">
        <div className="ic-forum-toolbar">
            <Button size="small" variant="secondary" onClick={onBack}>Back to threads</Button>
            <h2 className="ic-ellipsis">{shown.title}</h2>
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
        {detail ? <ol className="ic-forum-messages">
            {detail.messages.map(message => <li key={message.id} className="ic-forum-message">
                <strong>{forumMemberName(members, message.authorId)}</strong>
                <span className="ic-forum-time">{new Date(message.createdAt).toLocaleString()}</span>
                <p>{message.content}</p>
            </li>)}
        </ol> : !!session && !!ForumApi && !offline && !errorMessage &&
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

function ForumConversation({ room, expanded, toggle, restoreAdmissionFocus }: {
    room: Room; expanded: boolean; toggle: () => void; restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    const { channel, server, ids, session } = room;
    const record = useChannelRecord(channel, ids);
    const [tag, setTag] = useState("");
    const [sort, setSort] = useState<"latest" | "created">("latest");
    const [visibility, setVisibility] = useState<ForumVisibility>("public");
    const [postVisibility, setPostVisibility] = useState<ForumVisibility>("public");
    const [archived, setArchived] = useState(false);
    const [openThread, setOpenThread] = useState<ForumThread>();
    const [title, setTitle] = useState("");
    const [tags, setTags] = useState<string[]>([]);
    const [content, setContent] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const postAttempt = useRef<{ key: string; nonce: string }>();
    const threadReload = useRef<(failedOnly?: boolean) => void>(() => {});
    const config = channel.forum;
    const available = !!session && !!ForumApi;
    const canPost = available && server.canSend === true && channel.canPost === true;
    const canModerate = available && server.canSend === true && channel.canModerate === true;
    const archivedView = archived && canModerate;
    const forum = useForum(room, tag, sort, visibility, archivedView);
    const titleText = useRef<HTMLElement>(null);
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
        setTags(old => {
            const usable = old.filter(id => current.some(item => item.id === id && (!item.restricted || canModerate)));
            return usable.length === old.length ? old : usable;
        });
    }, [config, canModerate]);
    useEffect(() => {
        if (!room.forumRefresh) return;
        room.forumRefresh.current = failedOnly => {
            reloadRef.current.current(failedOnly);
            threadReload.current(failedOnly);
        };
        return () => { if (room.forumRefresh) room.forumRefresh.current = () => {}; };
    }, [room.forumRefresh]);
    const required = config?.tags.filter(item => item.required).map(item => item.id) ?? [];
    const missingRequired = required.filter(id => !tags.includes(id));
    function toggleTag(id: string) {
        setTags(old => old.includes(id) ? old.filter(value => value !== id) : [...old, id]);
    }
    async function submitPost(event: React.FormEvent) {
        event.preventDefault();
        if (!available || !canPost || busy) return;
        if (!title.trim() || !content.trim()) { setError("Add a title and starter message."); return; }
        if (missingRequired.length) { setError("Select every required tag."); return; }
        const key = JSON.stringify([title, tags, content, postVisibility]);
        const attempt = postAttempt.current;
        const nonce = attempt?.key === key ? attempt.nonce : crypto.randomUUID();
        postAttempt.current = { key, nonce };
        setBusy(true);
        setError(undefined);
        try {
            const result = await ForumApi!.forumPost(room.address, server.origin, server.id, channel.id,
                { nonce, title, tags, content, visibility: postVisibility }, session!.visit);
            if (result === "revoked") return room.revoked();
            const createdVisibility = postVisibility;
            postAttempt.current = undefined;
            setTitle(""); setTags([]); setContent(""); setPostVisibility("public");
            if (createdVisibility !== visibility) setVisibility(createdVisibility);
            else reloadRef.current.current();
            setOpenThread(result.thread);
        } catch (err) {
            if (err instanceof UnauthorizedResponse) return room.revoked();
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
            onBack={() => { setOpenThread(undefined); reloadRef.current.current(); }}
            onUpdated={updated => setOpenThread(current => current?.id === updated.id ? updated : current)} />} />;
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={people} />}
        chat={<main className={chat.chatContent}>
            <div className="ic-forum">
                {config?.guidelines && <p className="ic-forum-guidelines">{config.guidelines}</p>}
                {!available && <div className="ic-status">Sign in as a member to view forum threads.</div>}
                {available && canPost && !archivedView && <form className="ic-forum-post" onSubmit={submitPost}>
                    <input aria-label="New thread title" placeholder="Thread title" value={title} maxLength={100}
                        disabled={busy} onChange={event => setTitle(event.target.value)} />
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
                                onChange={event => setPostVisibility(event.target.checked ? "private" : "public")} />
                            Private thread (only you and moderators)
                        </label>
                    </div>
                    <textarea aria-label="Starter message" placeholder="Write the first post…" value={content} rows={3}
                        maxLength={2000} disabled={busy} onChange={event => setContent(event.target.value)} />
                    <Button size="small" disabled={busy} type="submit">Create post</Button>
                </form>}
                {error && <div className="ic-status" role="alert">{error}</div>}
                {available && forum.offline && <div className="ic-status" role="alert">Can’t refresh forum threads. <Button size="small" onClick={() => reloadRef.current.current()}>Retry</Button></div>}
                {available && forum.loading && !forum.page && <div className="ic-loading" role="status">Loading threads…</div>}
                {forum.page ? <>
                    <ol className="ic-forum-threads">
                        {forum.page.threads.map(({ thread, starter }) => <li key={thread.id}>
                            <button className="ic-forum-thread" onClick={() => setOpenThread(thread)}>
                                <span className="ic-forum-title">{thread.pinned ? "📌 " : ""}{thread.title}</span>
                                <span className="ic-forum-meta">
                                    {thread.tags.map(id => <span className="ic-forum-tag" key={id}>
                                        {config?.tags.find(item => item.id === id)?.name ?? id}
                                    </span>)}
                                    {thread.visibility === "private" && <span className="ic-forum-flag">Private</span>}
                                    {thread.locked && <span className="ic-forum-flag">Locked</span>}
                                    {thread.archived && <span className="ic-forum-flag">Archived</span>}
                                </span>
                                <span className="ic-forum-sub">{forumMemberName(people, starter.authorId)} · {new Date(starter.createdAt).toLocaleString()}</span>
                                <span className="ic-forum-preview">{starter.content}</span>
                            </button>
                        </li>)}
                    </ol>
                    {!forum.page.threads.length && <div className="ic-status">{
                        archivedView
                            ? visibility === "private" ? "No archived private threads." : "No archived threads."
                            : visibility === "private" ? "No private threads." : "No threads yet."
                    }</div>}
                    {forum.page.nextCursor && <Button size="small" variant="secondary" disabled={forum.loading || forum.loadingMore}
                        onClick={() => void forum.loadMore()}>{forum.loadingMore ? "Loading…" : "Load more threads"}</Button>}
                </> : null}
            </div>
        </main>} />;
}

function Session({ reads, address, accountId, session, sidebar, onMenu, onInvite }: Props) {
    const sessionOwnership = session?.ownership;
    const sessionMember = session?.memberId;
    const [attempt, retry] = useState(0);
    const [failed, setFailed] = useState(false);
    const [ownership, setOwnership] = useState<OwnershipView>();
    const ownershipGeneration = useRef(0);
    const [view, setView] = useState<ChannelDrafts & { source: Directory; server: Directory; channel?: Channel; }>();
    const attachmentReceipts = useMemo(() => new WeakMap<DraftAttachment, string>(), []);
    const source = view?.source;
    const server = view?.server;
    const channel = view?.channel;
    const visible = useRef(server);
    const ids = useMemo(createViewIds, [server?.origin, server?.id, server?.guildSnapshot?.id]);
    const read = useReadState(session ? null : accountId, address, server);
    useLayoutEffect(() => {
        visible.current = server;
        if (!server) return;
        reads.set(address, read);
        return () => { reads.delete(address); };
    }, [reads, address, read, server]);
    const [expanded, setExpanded] = useState(() => window.innerWidth >= 1000);
    const refreshDirectory = useRef<() => void>(() => {});
    const forumRefresh = useRef<(failedOnly?: boolean) => void>(() => {});
    const resumeDirectory = useRef<Directory | undefined>(undefined);
    const lastChannel = useRef<ReturnType<typeof trackLastChannel> | null>(null);

    // Permissions may change while the community is open. Refresh the directory
    // independently of history so a newly inaccessible channel can be removed.
    useEffect(() => {
        if (!source) return;
        // A local revoke changes the visible channels, not the lifetime of an in-flight poll.
        const { refresh: check, stop } = createDirectoryRefresh(source, () => loadDirectory(address, session), (next, started) => {
            if (!next) {
                session?.disconnect();
                setView(undefined);
                setFailed(true);
                return;
            }
            setView(current => {
                if (current?.source !== source) return current;
                const server = reconcileDirectory(started, current.server, next);
                return {
                    source: next, server,
                    channel: server.channels.find(c => c.id === current.channel?.id) ?? server.channels[0],
                    ...syncChannelDrafts(server.channels, current)
                };
            });
        }, () => document.hidden, resumeDirectory, () => visible.current ?? source);
        refreshDirectory.current = check;
        const timer = setInterval(check, 60_000);
        document.addEventListener("visibilitychange", check);
        return () => {
            stop();
            clearInterval(timer);
            document.removeEventListener("visibilitychange", check);
        };
    }, [address, source, session]);

    useEffect(() => {
        if (!source || !session || !directoryLive) return;
        const key = crypto.randomUUID();
        let stopped = false;
        const next = async () => {
            try {
                let notice = await directoryLive.watchDirectory(key, session.visit, source.origin, source.id);
                while (!stopped && notice !== "closed" && notice !== "revoked") {
                    if (notice !== "idle") {
                        // The directory does not say who owns the community.
                        readOwnership(true);
                        refreshDirectory.current();
                    }
                    // Idle notices only retry a failed read. Others keep their pages.
                    forumRefresh.current(notice === "idle");
                    notice = await directoryLive.nextDirectoryUpdate(key);
                }
                if (!stopped && notice === "revoked") session.disconnect();
            } catch {
                // Polling remains active when the optional live catalog route is unavailable.
            }
        };
        void next();
        return () => {
            stopped = true;
            directoryLive.unwatchDirectory(key);
        };
    }, [source, session]);

    useEffect(() => {
        let stopped = false;
        const focus = session?.admissionFocus;
        setFailed(false);
        loadDirectory(address, session).then(data => {
            if (stopped) return;
            const open = (saved?: string) => {
                const initial = data.channels.find(c => c.id === saved) ?? data.channels.find(c => c.type === "text" && c.name === "general");
                const channel = initial ?? data.channels[0];
                if (session) focus?.expectChannel({ accountId, address, visit: session.visit, origin: data.origin, id: data.id }, channel);
                setView({ source: data, server: data, channel, ...syncChannelDrafts(data.channels) });
            };
            if (session) return open();
            const key = `intercord:last-channel:${accountId}:${data.domain}:${data.id}`;
            lastChannel.current = trackLastChannel(key, open);
        }).catch(() => {
            if (!stopped) {
                focus?.cancel();
                setFailed(true);
            }
        });
        return () => {
            stopped = true;
            lastChannel.current?.stop();
            lastChannel.current = null;
        };
    }, [address, accountId, attempt, session]);

    useEffect(() => {
        if (!server || !channel) return;
        document.getElementById("ic-channel-" + channel.id)?.scrollIntoView({ block: "nearest" });
    }, [server, channel]);

    useEffect(() => {
        let stopped = false;
        const generation = ++ownershipGeneration.current;
        setOwnership(undefined);
        if (!sessionOwnership || !server) return;
        sessionOwnership().then(state => {
            const view = ownershipView(state, sessionMember);
            if (!stopped && generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
        return () => { stopped = true; };
    }, [sessionOwnership, sessionMember, server]);

    function refreshOwnership() {
        setOwnership(undefined);
        if (server) readOwnership();
    }

    // Keeps the current view, so a live notice does not close an open panel.
    function readOwnership(background = false) {
        const generation = ++ownershipGeneration.current;
        if (!sessionOwnership) return;
        sessionOwnership(background).then(state => {
            const view = ownershipView(state, sessionMember);
            if (generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
    }

    const draftKey = channel && channelDraftKey(channel);
    const owner = draftKey && view?.owners.get(draftKey);
    return <>
        {ReactDOM.createPortal(<GuildSidebar guildId={ids.guild} name={server?.name ?? address} onMenu={onMenu} onKeyDown={navigateChannels}
            header={<ServerHeader guildId={ids.guild} name={server?.name ?? address} description={server?.branding?.description}
                onMenu={onMenu} onInvite={onInvite}
                onManageChannels={session && ownership?.owner === sessionMember
                    ? () => openModal(props => <ChannelSettings modal={props} session={session} onSaved={() => refreshDirectory.current()} />)
                    : undefined} />}
            list={channel && server && <GuildChannels ids={ids} address={address} onInvite={onInvite} read={read}
                channels={server.channels} selected={channel.id} select={next => {
                    if (visible.current !== server) return;
                    setView(current => current?.server === server ? { ...current, channel: next } : current);
                    lastChannel.current?.choose(next.id);
                }} />} />, sidebar)}
        <div className="ic-community" onKeyDownCapture={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
            const field = event.currentTarget.querySelector<HTMLInputElement>(".ic-search input");
            if (field) {
                event.preventDefault();
                event.stopPropagation();
                field.focus();
                field.select();
            }
        }
    }}>
            {view && server && channel && draftKey && owner ? channel.type === "forum"
                ? <ForumConversation key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                    forumRefresh,
                    ownership, ownershipChanged: refreshOwnership,
                    beginDelete: read.beginDelete,
                    revoked: session?.disconnect ?? (() => setView(current => {
                        if (!current || current.owners.get(draftKey) !== owner) return current;
                        const channels = current.server.channels.filter(c => c.id !== channel.id);
                        return {
                            source: current.source, server: { ...current.server, channels },
                            channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                            ...syncChannelDrafts(channels, current)
                        };
                    }))
                }}
                    expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))} />
                : channel.type === "voice"
                ? <VoiceConversation key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                    ownership, ownershipChanged: refreshOwnership,
                    beginDelete: read.beginDelete,
                    revoked: session?.disconnect ?? (() => setView(current => {
                        if (!current || current.owners.get(draftKey) !== owner) return current;
                        const channels = current.server.channels.filter(c => c.id !== channel.id);
                        return {
                            source: current.source, server: { ...current.server, channels },
                            channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                            ...syncChannelDrafts(channels, current)
                        };
                    }))
                }} expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))} />
                : <Conversation markRead={read.markRead} key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                ownership, ownershipChanged: refreshOwnership, attachmentReceipts,
                beginDelete: read.beginDelete,
                revoked: session?.disconnect ?? (() => setView(current => {
                    if (!current || current.owners.get(draftKey) !== owner) return current;
                    const channels = current.server.channels.filter(c => c.id !== channel.id);
                    return {
                        source: current.source, server: { ...current.server, channels },
                        channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                        ...syncChannelDrafts(channels, current)
                    };
                }))
            }}
                expanded={expanded} toggle={() => setExpanded(!expanded)}
                restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                    accountId, address, visit: session.visit, origin: server.origin, id: server.id
                }, channel, title))}
                draft={view.drafts.get(draftKey) ?? { text: "" }}
                update={change => setView(current => {
                    if (!current || current.owners.get(draftKey) !== owner) return current;
                    const drafts = updateChannelDraft(current.drafts, draftKey, change);
                    return drafts === current.drafts ? current : { ...current, drafts };
                })} />
                : <div className="ic-loading" role="status">
                    {failed ? <>
                        <span>Couldn’t open <bdi>{address}</bdi>.</span>
                        <Button onClick={() => retry(i => i + 1)}>Retry</Button>
                    </> : server ? "No channels are available." : "Opening community…"}
                    {session && <Button variant="secondary" onClick={session.signOut}>Sign out</Button>}
                    {session && <Button variant="secondary" onClick={session.leave}>Leave community</Button>}
                </div>}
        </div>
    </>;
}

export function Community(props: Props) {
    return <Session key={props.session?.visit ?? props.accountId + ":" + props.address} {...props} />;
}
