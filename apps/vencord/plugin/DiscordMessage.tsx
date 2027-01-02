import "./message.css";

import { getUserSettingLazy } from "@api/UserSettings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import { getIntlMessage } from "@utils/discord";
import type { RenderModalProps } from "@vencord/discord-types";
import { findByCodeLazy, findByPropsLazy, findComponentByCodeLazy, findExportedComponentLazy } from "@webpack";
import { Avatar, closeModal, IconUtils, Modal, openModal, Popout, showToast, TextArea, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { CSSProperties, MouseEvent, ReactNode } from "react";

import { AutoModBlock } from "./autoModBlock";
import type { ViewIds } from "./viewIds";
import type { ChannelRecord } from "./ChannelView";
import type { Member, Message } from "./chat";
import { type FindMessages, MemberRoles, openMemberMenu } from "./MemberRoles";
import { pictureAddress } from "./memberProfile";
import { mentionContent } from "./MentionText";
import { emojiToken, mentionDraft, mentionsReader, mentionWire, messageText, type Names, withEmoji } from "./mentions";
import { authorColor } from "./nameColor";
import { openMessageMenu } from "./MessageMenu";
import { escapeFirst, handleSubmitKey, messageAction, quickDelete } from "./messageKeys";
import { plainMarkup, webLink } from "./links";
import { iconRole, useMemberIcon } from "./RoleIcon";
import { useOnScreen } from "./CustomEmoji";
import type { StickerView } from "./emojiList";
import { MessageStickers } from "./Stickers";
import { ChatMessage } from "./nativeMessage";
import { addReaction, ReactionIcon, ReactionPicker, setReaction, type Reacting } from "./Reactions";
import type { PinActions } from "./PinsPopout";
import type { ReactionDetails } from "./ReactionsDialog";
import type { Polling } from "./PollCard";
import { useEndPoll } from "./EndPoll";
import { hasRoom } from "./membershipReactions";
import { createThread, type MessageThreads, ThreadIcon, viewThread } from "./MessageThread";

const ChannelMessage = findComponentByCodeLazy("childrenExecutedCommand:", ".hideAccessories");
const ReplyQuote = findComponentByCodeLazy("isReplyAuthorBlocked:", ".onClickReply", "repliedAuthor:");
const referenceState = findByPropsLazy("LOADED", "DELETED", "NOT_LOADED");
const makeMessage = findByCodeLazy(".createFromServer(", ".isBlockedForMessage", "messageReference:");
const compactMode = getUserSettingLazy<boolean>("textAndImages", "messageDisplayCompact")!;
const Action = findComponentByCodeLazy("buttonClassName:", "dangerous:", "onTooltipShow:");
const useShift = findByCodeLazy("arguments[0]:window,", ".useState(", ".delete(", ".size&&(");
const Edit = findExportedComponentLazy("PencilIcon");
const Reply = findExportedComponentLazy("ArrowAngleLeftUpIcon");
const More = findExportedComponentLazy("MoreHorizontalIcon");
const Delete = findExportedComponentLazy("TrashIcon");
const PinIcon = findExportedComponentLazy("PinIcon");
const UserIcon = findExportedComponentLazy("UserIcon");
const Id = findExportedComponentLazy("IdIcon");

// Keep the same default avatar color across visits.
function avatarSeed(value: string) {
    let hash = 0;
    for (const c of value) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
    return String(hash + 1);
}

// The member's own picture, or Discord's default one for their account. Without
// an account ID, a default picture by member ID.
function avatar(id: string, member?: Member) {
    const discordId = member?.discordId;
    if (discordId && member.profile?.avatar) return pictureAddress(discordId, member.profile.avatar);
    return IconUtils.getDefaultAvatarURL(discordId ?? String(Number(avatarSeed(id)) * 4194304), "0");
}

export function MemberAvatar({ member, size, cached }: { member: Member; size: 24 | 32 | 40 | 48 | 80; cached?: (src: string) => boolean; }) {
    const src = avatar(member.id, member);
    // A pin can outlive its author's visible messages. It never initiates an avatar download.
    if (cached && (!src || !cached(src))) {
        return <span className="ic-pin-avatar" aria-hidden><UserIcon size="md" color="currentColor" /></span>;
    }
    return <Avatar size={`SIZE_${size}`} aria-hidden src={src} />;
}

interface Props {
    ids: ViewIds;
    channel: ChannelRecord;
    message: Message;
    member?: Member;
    parent?: Message;
    parentMember?: Member;
    find: FindMessages;
    names?: Names;
    stickers?: StickerView;
    groupId: string;
    attachmentsId?: string;
    avatarReceipts?: Set<string>;
    restoreFocus?: () => void;
    limitTabs?: () => void;
    actions?: {
        edit?: (message: Message, content: string) => Promise<void>;
        // Keeps the loaded rows while an editor is open. The lab's guest has no such thing.
        holdRows?: () => () => void;
        remove: (message: Message) => Promise<void>;
        reply?: (message: Message, event?: { shiftKey?: boolean; }) => void;
        // Whose messages these controls edit and remove. The lab has one guest.
        self?: string;
        removeOthers?: boolean;
        react?: Reacting;
        reactions?: ReactionDetails;
        pins?: PinActions;
        polls?: Polling;
        threads?: MessageThreads;
    };
}

function errorToast() {
    showToast({ text: getIntlMessage("INLINE_NOTICE_GENERIC_ERROR"), variant: "critical" });
}

async function copy(text: string) {
    try {
        await copyToClipboard(text);
        showToast({ text: getIntlMessage("COPIED_TEXT"), variant: "success" });
    } catch {
        errorToast();
    }
}

function InlineEdit({ message, save, close, names }: {
    names?: Names; message: Message; save: NonNullable<NonNullable<Props["actions"]>["edit"]>; close: () => void;
}) {
    const mounted = useRef(false);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    // Mentions are names here. The first ones stay what they are, whoever is renamed meanwhile.
    const [{ text: shown, picked }, setShown] = useState(mentionDraft(message.content, names));
    const [value, setValue] = useState(shown);
    // The text that this edit started from. Another device can change it meanwhile.
    const [base, setBase] = useState(message.content);
    const wire = value === shown ? base : mentionWire(value, withEmoji(value, picked, names?.emoji));
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState<string>();
    const valid = (!!value.trim() || (!!message.attachments || !!message.stickers) && !value) && Array.from(wire).length <= 2000;
    // Saving disables the field, which drops focus. Escape still belongs to this
    // edit: it waits for a running save and cancels an idle or failed one.
    useLayoutEffect(() => escapeFirst("edit", () => { if (!busy) close(); }), [busy]);
    const replaced = !busy && message.content !== base && message.content !== wire;
    useLayoutEffect(() => {
        // Nothing was typed, so go on from the new text.
        if (!replaced || wire !== base) return;
        const next = mentionDraft(message.content, names);
        setBase(message.content);
        setShown(next);
        setValue(next.text);
    }, [replaced, message.content]);
    async function submit() {
        if (busy || !valid) return;
        // An untouched text never overwrites a newer one.
        if (wire === message.content || wire === base) return close();
        setBusy(true);
        setFailed(undefined);
        try {
            await save(message, wire);
            // A newer editor may now own this row and its focus.
            if (mounted.current) close();
        } catch (error) {
            setBusy(false);
            setFailed(error instanceof AutoModBlock ? error.message : getIntlMessage("INLINE_NOTICE_GENERIC_ERROR"));
        }
    }
    return <div className="ic-inline-edit" onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape" && !busy && !e.nativeEvent.isComposing) {
            e.preventDefault();
            close();
        } else if (e.target instanceof HTMLTextAreaElement) handleSubmitKey(e, submit);
    }}>
        <TextArea aria-label={getIntlMessage("EDIT_MESSAGE")} value={value} onChange={next => { setValue(next); setFailed(undefined); }}
            disabled={busy} autoFocus rows={1} autosize maxRows={10}
            error={failed} />
        <div className="ic-edit-actions">
            <span className="ic-announcements" role="alert">{failed}</span>
            <span role="status">{replaced && "This message was changed elsewhere. Saving replaces the new text."}</span>
            {!valid && <span role="status">{2000 - Array.from(wire).length}</span>}
            <Button variant="secondary" size="small" onClick={close} disabled={busy}>{getIntlMessage("CANCEL")}</Button>
            <Button size="small" onClick={submit} disabled={busy || !valid}>{getIntlMessage("SAVE")}</Button>
        </div>
    </div>;
}

function useRecord(ids: ViewIds, channel: ChannelRecord, message?: Message, member?: Member, names?: Names, as: "row" | "preview" | "quote" = "row") {
    return useMemo(() => {
        if (!message) return;
        const name = member?.name ?? "Unknown member";
        const preview = as === "preview", id = ids.message(channel.id, message.id, preview);
        const record = makeMessage({
            id, channel_id: channel.id, type: 0, flags: 0, pinned: !preview && !!message.pinned,
            author: { id: ids.member(message.authorId), username: name, global_name: name, avatar: null, discriminator: "0" },
            // The card below the row asks a poll's question.
            content: message.poll && as === "row" ? "" : plainMarkup(as === "quote" ? message.content && messageText(message, names) : message.content, as === "row"),
            timestamp: message.createdAt, edited_timestamp: message.editedAt ?? null,
            mentions: [], mention_roles: [], attachments: [], embeds: [],
            // For a quote without a text. Discord only looks whether there are any.
            ...as === "quote" && message.stickers && { sticker_items: message.stickers.map(({ id, name }) => ({ id, name, format_type: 1 })) }
        });
        if (message.poll && as === "preview") record.customRenderedContent = { content: [message.content], hasSpoilerEmbeds: false, hasBailedAst: false };
        else if (names && as !== "quote" && !message.poll) {
            if (/<@[!&]?\d+>|@(?:everyone|here)/.test(message.content) || names.emoji && emojiToken.test(message.content)) record.customRenderedContent = {
                content: mentionContent(plainMarkup(message.content, as === "row", true), message.content, names, message.mentions, { channelId: channel.id, messageId: id }),
                hasSpoilerEmbeds: false, hasBailedAst: false
            };
            record.mentioned = mentionsReader(message.mentions, names);
        }
        return record;
    }, [ids, channel, message, member?.name, names, as]);
}

function NativeMessage({ ids, channel, message, member, parent, parentMember, groupId, attachmentsId, buttons, editor, preview, find, names, onScreen }: Pick<Props,
    "names" | "ids" | "attachmentsId" | "channel" | "message" | "member" | "groupId" | "parent" | "parentMember" | "find"> & {
    buttons?: ReactNode; editor?: ReactNode; preview?: boolean; onScreen?: boolean;
}) {
    const compact = compactMode.useSetting();
    const record = useRecord(ids, channel, message, member, names, preview ? "preview" : "row");
    const quoted = useRecord(ids, channel, parent, parentMember, names, "quote");
    // The header is memoized, so keep the author between renders.
    const author = useMemo(() => ({ nick: member?.name ?? "Unknown member", ...authorColor(member) }), [member]);
    const roleIcon = useMemberIcon(ids, member, onScreen);
    const quote = useRef<HTMLDivElement>(null);
    function jumpToParent() {
        function jump() {
            const row = quote.current?.closest(".ic-history")?.querySelector<HTMLElement>("#ic-post-" + message.replyTo);
            row?.scrollIntoView({ block: "center" });
            row?.querySelector<HTMLElement>('[role="article"]')?.focus({ preventScroll: true });
            return !!row;
        }
        if (!jump()) {
            // A search can match the reply while hiding its parent.
            find("");
            requestAnimationFrame(jump);
        }
    }
    const fallback = <div className="ic-reference">{parent
        ? <><strong>{parentMember?.name}</strong> {messageText(parent, names)}</> : "Original message unavailable"}</div>;
    // Never supply NOT_LOADED. Discord plugins can try to fetch that ID on hover.
    const reply = message.replyTo && (quoted || message.parentDeleted ? <ErrorBoundary fallback={() => fallback}>
        <div className="ic-quote" ref={quote} style={parent && messageStyle(parent, parentMember)}>
            <ReplyQuote baseMessage={record} baseAuthor={{ nick: member?.name, ...authorColor(member) }} channel={channel}
                referencedMessage={quoted ? { state: referenceState.LOADED, message: quoted } : { state: referenceState.DELETED }}
                repliedAuthor={quoted && { nick: parentMember?.name, ...authorColor(parentMember) }}
                content={quoted?.content} compact={compact} showReplySpine isReplySpineClickable={!!quoted}
                isReplyAuthorBlocked={false} isReplyAuthorIgnored={false}
                onClickReply={parent && jumpToParent} />
        </div>
    </ErrorBoundary> : fallback);

    // The compact preview renderer does not attach message controls.
    if (preview || !ChatMessage) return <>{!preview && message.replyTo && fallback}<ChannelMessage id={"ic-preview-" + record.id} channel={channel}
        message={record} isGroupStart={groupId === message.id} compact={compact} hideAccessories
        inlineEditor={editor} subscribeToComponentDispatch={false} /></>;
    return <ChatMessage id={"ic-message-" + record.id} channel={channel} message={record}
        compact={compact} groupId={ids.message(channel.id, groupId)}
        intercord={{
            buttons, editor, reply, author, roleIcon,
            describedBy: [quoted && "message-reply-context-" + record.id, attachmentsId, message.pinned && "ic-pinned-" + message.id].filter(Boolean).join(" ") || undefined
        }} />;
}

function messageStyle(message: Message, member?: Member) {
    return { "--ic-avatar": `url("${avatar(message.authorId, member)}")` } as CSSProperties;
}

function DeleteConfirmation({ names, stickers, ids, channel, message, member, actions, modal, find }: Props & { modal: RenderModalProps; }) {
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    async function remove() {
        if (busy || !actions) return;
        setBusy(true);
        setFailed(false);
        try {
            await actions.remove(message);
            modal.onClose();
        } catch {
            setBusy(false);
            setFailed(true);
        }
    }
    return <Modal {...modal} role="alertdialog" title={getIntlMessage("DELETE_MESSAGE_TITLE")}
        subtitle={getIntlMessage("DELETE_MESSAGE_BODY")}
        notice={failed ? { message: getIntlMessage("INLINE_NOTICE_GENERIC_ERROR"), type: "critical" } : undefined}
        actions={[
            { text: getIntlMessage("CANCEL"), variant: "secondary", onClick: modal.onClose, disabled: busy },
            { text: getIntlMessage("DELETE"), variant: "critical-primary", onClick: remove, loading: busy, disabled: busy }
        ]}>
        <div className="ic-message ic-delete-preview" style={messageStyle(message, member)} inert>
            <NativeMessage ids={ids} names={names} channel={channel} message={message} member={member} groupId={message.id} find={find} preview />
            {stickers && message.stickers && <MessageStickers stickers={message.stickers} view={stickers} />}
        </div>
    </Modal>;
}

type MenuActions = Parameters<typeof openMessageMenu>[1];

function MessageActions({ handlers, menu, limitTabs }: Pick<Props, "limitTabs"> & { handlers: MenuActions; menu: (event: MouseEvent) => void; }) {
    const shift = useShift(window);
    // Rows keep their toolbar after use, and Shift adds buttons to all of them.
    useLayoutEffect(() => limitTabs?.(), [shift]);
    return <>
        {shift && <Action label={getIntlMessage("COPY_ID_MESSAGE")} icon={Id} onClick={handlers.copyId} />}
        {handlers.react && <Action label={addReaction()} icon={ReactionIcon} onClick={handlers.react} />}
        {handlers.edit && <Action label={getIntlMessage("EDIT_MESSAGE")} icon={Edit} onClick={handlers.edit} />}
        {handlers.reply && <Action label={getIntlMessage("MESSAGE_ACTION_REPLY")} icon={Reply} onClick={handlers.reply} />}
        {handlers.startThread && <Action label={createThread()} icon={ThreadIcon} onClick={handlers.startThread} />}
        {handlers.viewThread && <Action label={viewThread()} icon={ThreadIcon} onClick={handlers.viewThread} />}
        {shift && handlers.remove
            ? <Action label={getIntlMessage("DELETE_MESSAGE")} icon={Delete} dangerous onClick={handlers.remove} />
            : <Action label={getIntlMessage("MORE")} icon={More} onClick={menu} />}
    </>;
}

function authorTarget(target: EventTarget) {
    return (target as Element).closest<HTMLElement>('[class^="username_"], img[class^="avatar_"], img[class^="replyAvatar_"]');
}

export function DiscordMessage(props: Props) {
    const { message, member, actions, find } = props;
    const own = actions && message.authorId === (actions.self ?? "guest");
    // As in Discord, nobody edits a poll.
    const edit = own && !message.poll ? actions.edit : undefined;
    const removable = own || actions?.removeOthers;
    const [editRequested, setEditRequested] = useState(false);
    const editing = editRequested && !!edit;
    // A readable row can outlive posting rights. Don't restart its editor on a later grant.
    useLayoutEffect(() => {
        if (editRequested && !edit) setEditRequested(false);
    }, [editRequested, !edit]);
    useLayoutEffect(() => editing ? actions?.holdRows?.() : undefined, [editing]);
    const root = useRef<HTMLDivElement>(null);
    // A page of messages has many rows, and only some of them are in sight.
    const onScreen = useOnScreen(root, !!iconRole(member)?.icon);
    const { avatarReceipts } = props;
    const picture = avatar(message.authorId, member);
    useLayoutEffect(() => {
        if (!avatarReceipts || !picture) return;
        const image = root.current?.querySelector<HTMLImageElement>('img[class^="avatar_"]');
        if (image && image.getAttribute("src") !== picture) image.setAttribute("src", picture);
    }, [avatarReceipts, picture, props.groupId]);
    const [picking, setPicking] = useState(false);
    const react = actions?.react?.add && hasRoom(message.reactions) ? actions.react : undefined;
    const author = useRef<HTMLElement | null>(null);
    const [showAuthor, setShowAuthor] = useState<"member" | "parent">();
    const shown = showAuthor === "parent" ? props.parentMember : member;

    function toggleAuthor(target: EventTarget) {
        const element = authorTarget(target);
        if (!member || !element) return;
        author.current = element;
        const which = element.closest(".ic-quote") ? "parent" : "member";
        setShowAuthor(open => open === which ? undefined : which);
    }

    // The dialog is outside this row. When someone else deletes the message, or
    // the member may no longer do it, there is nothing left to confirm.
    const dialog = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        if (removable) return () => {
            if (dialog.current) closeModal(dialog.current);
        };
    }, [removable]);

    function remove(event: MouseEvent | React.KeyboardEvent) {
        if (!actions || !removable) return;
        if (event?.shiftKey) actions.remove(message).catch(errorToast);
        else dialog.current = openModal(modal => <DeleteConfirmation {...props} modal={modal} />, {
            onCloseCallback() {
                dialog.current = undefined;
                props.restoreFocus?.();
            }
        });
    }
    const endPoll = useEndPoll(message, own ? actions.polls : undefined, props.restoreFocus);
    const handlers: MenuActions = {
        edit: edit ? () => setEditRequested(true) : undefined,
        remove: removable ? remove : undefined,
        react: react && (() => setPicking(true)),
        reactions: actions?.reactions && { details: actions.reactions, message },
        pin: actions?.pins && { actions: actions.pins, message },
        endPoll,
        startThread: actions?.threads?.start && !message.thread ? () => actions.threads?.start?.(message) : undefined,
        viewThread: actions?.threads && message.thread ? () => actions.threads?.open(message.thread!) : undefined,
        reply: actions?.reply && ((event?: { shiftKey?: boolean; }) => actions.reply?.(message, event)),
        copy: () => copy(message.content),
        copyId: () => copy(message.id)
    };
    function menu(event: MouseEvent) {
        const author = (event.target as Element).closest(".ic-quote") ? props.parentMember : member;
        if (author && authorTarget(event.target)) return openMemberMenu(event, author, find, props.ids, { restoreFocus: props.restoreFocus });
        if (editing) {
            event.stopPropagation();
            return;
        }
        openMessageMenu(event, handlers, props.ids, author, props.restoreFocus);
    }

    // Intercept the native header before its Discord profile and mention handlers.
    function guard(event: MouseEvent) {
        if (webLink(event.target)) return;
        if (!authorTarget(event.target) && (event.target as Element).closest('[role="group"], .ic-inline-edit, .ic-quote')) return;
        if (event.type !== "mousedown") event.preventDefault();
        event.stopPropagation();
        if (event.type === "click") toggleAuthor(event.target);
    }
    return <>
        <div className="ic-message" ref={root} style={messageStyle(message, member)}
            onLoadCapture={avatarReceipts && (event => {
                const image = event.target as HTMLImageElement;
                if (!picture || !image.matches('img[class^="avatar_"]') || image.getAttribute("src") !== picture ||
                    !image.naturalWidth || avatarReceipts.has(picture)) return;
                if (avatarReceipts.size >= 128) avatarReceipts.delete(avatarReceipts.values().next().value!);
                avatarReceipts.add(picture);
            })}
            onContextMenuCapture={menu} onClickCapture={guard} onDoubleClickCapture={guard}
            onMouseDownCapture={guard} onAuxClickCapture={guard}
            onKeyDownCapture={e => {
                if (e.key === "Enter" && webLink(e.target)) return;
                if (!authorTarget(e.target) && (e.target as Element).closest('[role="group"], .ic-inline-edit, .ic-quote')) return;
                const pressed = e.defaultPrevented || !(e.target instanceof Element) ? undefined :
                    quickDelete(e.nativeEvent, e.target, editing) ? "remove" as const : messageAction(e.nativeEvent, e.target, editing);
                const run = pressed && handlers[pressed];
                if (run) {
                    e.preventDefault();
                    e.stopPropagation();
                    run(e as unknown as MouseEvent);
                }
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.repeat) toggleAuthor(e.target);
                }
            }}>
            {message.pinned && <span id={"ic-pinned-" + message.id} className="ic-pin-mark" role="img" aria-label="Pinned Message">
                <PinIcon size="xs" color="currentColor" aria-hidden />
            </span>}
            <ErrorBoundary fallback={() => <div className="ic-message-fallback">
                <strong>{props.member?.name}</strong> {messageText(props.message, props.names)}
            </div>}>
                <NativeMessage {...props} onScreen={onScreen} buttons={editing ? null : <MessageActions handlers={handlers} menu={menu} limitTabs={props.limitTabs} />}
                    editor={editing ? <InlineEdit message={message} names={props.names} save={edit}
                        close={() => {
                            setEditRequested(false);
                            root.current?.querySelector<HTMLElement>('[role="article"]')?.focus({ preventScroll: true });
                        }} /> : undefined} />
            </ErrorBoundary>
        </div>
        {picking && react && <ReactionPicker close={() => {
            setPicking(false);
            props.restoreFocus?.();
        }} choose={emoji => setReaction(react, message, emoji, true)} />}
        {showAuthor && shown && <Popout targetElementRef={author} position="right" shouldShow
            onRequestClose={() => setShowAuthor(undefined)}
            renderPopout={() => <MemberRoles ids={props.ids} member={shown} avatar={<MemberAvatar member={shown} size={40} />}
                find={find} from={{ close: () => setShowAuthor(undefined), restoreFocus: props.restoreFocus }} />}>
            {() => null}
        </Popout>}
    </>;
}
