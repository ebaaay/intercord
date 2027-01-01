import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy, findByPropsLazy } from "@webpack";
import { getIntlMessageFromHash as label } from "@utils/discord";
import { Clickable, i18n, Tooltip, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { MouseEvent, ReactNode } from "react";

import { attachmentApi } from "./api";
import { canAttach, canPost, type Member, type Message } from "./chat";
import { DEFAULT_ATTACHMENT_LIMITS } from "./attachment";
import { forumMemberName } from "./memberProfile";
import { type Editor, plainEditor, useMentionPicker } from "./MentionPicker";
import { EmojiButton } from "./EmojiPicker";
import type { StickerView } from "./emojiList";
import type { SentSticker } from "./expressions";
import { StickerButton } from "./StickerPicker";
import { StickerPicture } from "./Stickers";
import { mentionWire, pickMention, type Suggestion, withEmoji } from "./mentions";
import { authorColor } from "./nameColor";
import { ReplyBar } from "./replyBar";
import { escapeFirst, handleSubmitKey } from "./messageKeys";
import { changeDraft, changeDraftAttachments, changeDraftSticker, deliverDraft, richValue, type Draft, type DraftChange, type SendDraft, type Unsent } from "./draft";
import { discordText } from "./discordText";
import { draftAttachment } from "./imageMetadata";
import { limitRules } from "./rateLimit";
import { InviteWarning } from "./InviteWarning";
import { RateLimitNotice, useSecondsLeft } from "./RateLimitNotice";
import { AttachMenu } from "./AttachMenu";
import { type PollMaker, usePollDialog } from "./PollDialog";
import type { Room } from "./room";
import { TimeoutNotice } from "./TimeoutNotice";
import { Typing, useTyping } from "./Typing";
import { UploadStatus } from "./UploadStatus";

const SendIcon = findExportedComponentLazy("SendMessageIcon");
const TextArea = findComponentByCodeLazy("editorClassName", "CHANNEL_TEXT_AREA");
const inputTypes = findByPropsLazy("GENERIC_RICH_TEXTAREA", "USER_PROFILE_REPLY");
const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");
const replyBar = findCssClassesLazy("clipContainer", "container", "replyBar", "text", "replyLabel", "actions");
const AtIcon = findExportedComponentLazy("AtIcon");
const CloseIcon = findExportedComponentLazy("CircleXIcon");
const PlusIcon = findExportedComponentLazy("PlusMediumIcon");
const input = findCssClassesLazy("channelTextArea", "scrollableContainer", "themedBackground");

const unsentTexts: Record<Unsent, string> = {
    stopped: "This message wasn’t sent. It was kept with its files.",
    left: "This message wasn’t sent, because you left the channel during the upload. It was kept with its files.",
    failed: "A file couldn’t be uploaded, so this message wasn’t sent. It was kept with its files.",
    sticker: "This message wasn’t sent, because its sticker was deleted. Remove it or choose another one."
};

// A draft can outlive the right place for its sticker, which then is only a name.
const noStickers = { failed: true, byId: new Map() } as unknown as StickerView;

function DiscordComposer({ place, audience, draft, extra, change, submit, attach, buttons, editor }: {
    // At the right end of the box.
    buttons?: () => ReactNode;
    // How much longer the shown text is than the one that is sent.
    extra: number; editor: { current: Editor | null; };
    attach?: (className?: string) => ReactNode; place: string; audience: string; draft: Draft; change: (text: string) => void; submit: () => Promise<boolean>;
}) {
    // Use Discord's form editor. Never mount a Discord channel send action, uploads or commands.
    const channel = useMemo(() => makeChannel({ id: "0", type: 1 }), []);
    const type = useMemo(() => ({
        ...inputTypes.GENERIC_RICH_TEXTAREA,
        submit: { clearOnSubmit: true, useDisabledStylesOnSubmit: true },
        disableAutoFocus: true
    }), []);
    // While someone types, the editor's own nodes go back to it. A draft changed elsewhere, as after a
    // switch or a send, is built from its text.
    const built = useMemo(() => richValue(draft.text), [draft.text]);
    const [typed, setTyped] = useState<{ text: string; value: unknown }>();
    return <TextArea className="ic-native-editor" channel={channel} type={type}
        placeholder={`Message ${place}`} accessibilityLabel={`Message ${place} ${audience}`}
        renderButtons={buttons} renderAttachButton={attach && ((_replying: boolean, className?: string) => attach(className))}
        maxCharacterCount={2000 + extra} setEditorRef={(next: Editor | null) => { editor.current = next; }} textValue={draft.text}
        richValue={typed?.text === draft.text ? typed.value : built}
        onChange={(_event: unknown, text: string, value: unknown) => {
            if (typeof text !== "string" || draft.sending) return;
            setTyped(value === undefined ? undefined : { text, value });
            change(text);
        }}
        onSubmit={async () => ({ shouldClear: await submit(), shouldRefocus: true })} />;
}

export function Composer({ room, polls, messages, people, draft, update, send, sent, clearSearch, place = "#" + room.channel.name, check, stickers }: {
    // Only where messages can have them.
    stickers?: StickerView;
    // Where the text goes, for the label of the box.
    place?: string;
    // What else must be right before it may be sent.
    check?: () => boolean;
    clearSearch?: () => void; messages?: Message[];
    // Only on hosts with polls.
    polls?: PollMaker;
    people: Member[]; room: Room; draft: Draft; update: (change: DraftChange) => void; send: SendDraft; sent: () => void;
}) {
    const { channel, server, session } = room;
    const sender = session ? forumMemberName(people, session.memberId) : "Lab guest";
    const audience = session ? "as " + sender : "publicly as Lab guest";
    const { text, failedNonce, refused, reply, limited, picked } = draft;
    // What an unconfirmed message said stays as it was sent.
    const named = failedNonce ? picked : withEmoji(text, picked, room.names?.emoji);
    const wire = mentionWire(text, named);
    const rules = limitRules(room);
    const waitSeconds = useSecondsLeft(limited, rules);
    const sending = !!draft.sending;
    useEffect(() => {
        if (reply) footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    }, [reply]);
    const canSend = server.canSend && canPost(channel);
    const { typists, typed } = useTyping(room, canSend && server.timedOutUntil === undefined, messages);
    function write(next: string) {
        // The editor also reports the text that it was given.
        if (!sending && next !== text && next.trim()) typed();
        // A mention that was just picked is in the newest draft only.
        update(current => changeDraft(current, next, current.reply));
    }
    const editor = useRef<HTMLTextAreaElement>(null);
    const footer = useRef<HTMLDivElement>(null);
    const [sentCount, setSentCount] = useState(0);
    const [news, setNews] = useState("");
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
    const attachmentLimits = canSend && session && server.messageAttachments && attachmentApi && canAttach(channel)
        ? server.attachmentLimits ?? DEFAULT_ATTACHMENT_LIMITS : undefined;
    const files = draft.attachments ?? [];
    const sticker = draft.stickers?.[0];
    const fileSizeLimit = attachmentLimits?.maxFileBytes;
    const fileSizeLabel = fileSizeLimit === undefined ? undefined : fileSizeLimit % (1024 * 1024) === 0
        ? `${fileSizeLimit / (1024 * 1024)} MiB` : `${fileSizeLimit.toLocaleString()} bytes`;
    const exceedsFileSize = (file: File) => file.size < 1 || (fileSizeLimit !== undefined && file.size > fileSizeLimit);
    const draftExceedsLimits = !!attachmentLimits &&
        (files.length > attachmentLimits.maxFilesPerMessage || files.some(({ file }) => exceedsFileSize(file)));
    const remaining = 2000 - Array.from(wire).length;
    const ready = canSend && (!sticker || !!stickers) && (files.length ? !!attachmentLimits && (!draftExceedsLimits || !!failedNonce) : !!text.trim() || !!sticker) &&
        remaining >= 0 && !sending && !waitSeconds;
    const submit = () => ready ? deliver(draft) : Promise.resolve(false);
    async function deliver(now: Draft) {
        if (busy.current || check?.() === false) return false;
        busy.current = true;
        setFileError(false);
        setNews("");
        try {
            const delivered = await deliverDraft(named === picked ? now : { ...now, picked: named }, update, send, rules);
            // A failure has its own alert.
            setNews(!delivered ? "" : files.length ? "Message sent." : now.stickers ? "Sticker sent." : "");
            if (!delivered) return false;
            sent();
            // The native Slate instance retains its internal document after an external send.
            setSentCount(count => count + 1);
            return true;
        } finally {
            busy.current = false;
        }
    }

    // As in Discord, a sticker alone goes out at once. Beside a text, a file or a wait it stays with the message.
    function chooseSticker(chosen?: SentSticker) {
        if (busy.current || sending) return;
        if (chosen && canSend && !text.trim() && !files.length && !waitSeconds) return void deliver(changeDraftSticker(draft, chosen));
        update(current => changeDraftSticker(current, chosen));
        setNews(chosen ? `Sticker ${chosen.name} added to your message.` : "Sticker removed.");
    }

    const nativeEditor = useRef<Editor | null>(null);
    const shownEditor = () => draft.plain ? editor.current && plainEditor(editor.current, write) : nativeEditor.current;
    const suggestions = useMentionPicker({
        names: canSend && !sending ? room.names : undefined, all: channel.canMentionAll === true, text, box: footer, pictures: room.avatarReceipts,
        recent: () => [...new Set(messages?.map(message => message.authorId).reverse())],
        editor: shownEditor,
        pick(suggestion: Suggestion) {
            if (suggestion.kind === "emoji") return suggestion.label;
            if (suggestion.kind === "everyone") return "@everyone";
            const next = [...picked ?? []];
            const { label } = pickMention(next, suggestion.name, suggestion.token);
            update(current => current.sending ? current : { ...current, picked: next });
            return label;
        }
    });

    const emojiView = room.names?.emoji;
    const focusBox = () => footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    const emojiButton = emojiView && canSend ? () => <EmojiButton disabled={sending} name={server.name} view={emojiView} insert={emoji => shownEditor()?.appendText(emoji, null, false)}
        restoreFocus={focusBox} /> : undefined;
    const stickerButton = stickers && canSend ? () => <StickerButton disabled={sending} name={server.name} view={stickers} choose={chooseSticker} restoreFocus={focusBox} /> : undefined;
    const buttons = stickerButton || emojiButton ? () => <>{stickerButton?.()}{emojiButton?.()}</> : undefined;

    function cancelReply() {
        if (busy.current || sending) return;
        update(changeDraft(draft, text));
        footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
    }

    const replying = canSend && !!reply && !sending;
    useLayoutEffect(() => {
        if (replying) return escapeFirst("reply", cancelReply);
    }, [replying, draft, update]);

    const author = reply && people.find(m => m.id === reply.authorId);
    const color = authorColor(author);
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
    // Discord's switch, which every reply starts with on. Nobody mentions themselves.
    const mentioning = !draft.quiet;
    const toggle = room.names && reply && reply.authorId !== session?.memberId && <>
        <Tooltip text={mentioning ? discordText("DH2o6R", "Click to disable pinging the original author.") : discordText("utGGIY", "Click to enable pinging the original author.")}>
            {props => <Clickable {...props} className="ic-reply-mention" role="switch" aria-checked={mentioning}
                aria-label={`Mention ${author?.name ?? "the author"}`} onMouseDown={(event: MouseEvent) => event.preventDefault()}
                onClick={() => update(current => current.sending ? current : { ...current, quiet: mentioning })}>
                <AtIcon size="xs" color="currentColor" aria-hidden />{mentioning ? discordText("p9jC2r", "On") : discordText("U7f3bK", "Off")}
            </Clickable>}
        </Tooltip>
        <span className="ic-reply-separator" aria-hidden />
    </>;
    const fallback = () => <div className={replyBar.clipContainer}>
        <div className={replyBar.container}>
            <div className={replyBar.replyBar}>
                <Clickable className={classes(replyBar.text, replyBar.replyLabel)} onClick={jump}>
                    {i18n.intl.formatToPlainString(i18n.t.EpJL4E, { username: author?.name ?? "Unknown" })}
                </Clickable>
                {toggle}
                <Clickable className={replyBar.actions} aria-label={label("jSnJGT")} onClick={cancelReply}>
                    <CloseIcon size="sm" color="currentColor" />
                </Clickable>
            </div>
        </div>
    </div>;
    // Discord's place for it: inside the box, on the left.
    const full = sending || !!attachmentLimits && files.length >= attachmentLimits.maxFilesPerMessage;
    const pickFiles = () => { if (!full) picker.current?.click(); };
    const createPoll = usePollDialog(room, polls && { ...polls, allowed: polls.allowed && canSend }, sent,
        () => footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus());
    // With a second thing to add, the button opens a menu, as in Discord.
    const attach = polls?.allowed && canSend && server.timedOutUntil === undefined ? (className?: string) => <AttachMenu className={className} disabled={sending} full={full}
        upload={attachmentLimits && pickFiles} createPoll={createPoll} /> : attachmentLimits && ((className?: string) => <Clickable className={classes("ic-attach", className)}
        aria-label="Attach files" aria-disabled={full} onClick={pickFiles}>
        <PlusIcon color="currentColor" aria-hidden />
    </Clickable>);
    // Screen readers may keep quiet about a busy part, and an upload takes minutes.
    const waiting = sending && !files.length;
    return <div className="ic-composer" ref={footer} tabIndex={-1} aria-busy={waiting} onKeyUp={suggestions.look} onClick={suggestions.look} onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) suggestions.close();
    }} onKeyDownCapture={e => {
        // For React the menu of the plus button is in here, but not on the page.
        if (footer.current && !footer.current.contains(e.target as Node)) return;
        if (suggestions.keyDown(e)) return;
        // Discord's editor sends nothing by itself while it is empty.
        if (sticker && !text.trim() && (e.target as Element).matches("[contenteditable=true],textarea")) {
            handleSubmitKey(e, () => void submit());
            if (e.defaultPrevented) return e.stopPropagation();
        }
        if (e.key === "Escape" && (reply || sending) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            cancelReply();
        }
    }}>
        {suggestions.list}
        {typists && <Typing members={typists} people={people} />}
        {canSend && reply && <ErrorBoundary fallback={fallback}>
            {ReplyBar ? <ReplyBar name={author?.name ?? "Unknown"} color={color.colorString} roleName={color.colorRoleName} toggle={toggle} jump={jump} cancel={cancelReply} /> : fallback()}
        </ErrorBoundary>}
        {canSend && <RateLimitNotice limit={limited} seconds={waitSeconds} />}
        {draft.autoModNotice && <div className="ic-status" role="alert">{draft.autoModNotice}</div>}
        {canSend && failedNonce && !limited && !sending && <div className="ic-status" role="alert">
            {refused ? "This message wasn’t sent. The community refused it." : draft.unsent ? unsentTexts[draft.unsent] : "Couldn’t confirm delivery."} {draft.unsent !== "sticker" && <Button size="small" onClick={submit} disabled={!ready}>Retry</Button>}
        </div>}
        {sending && session && files.length > 0 && <UploadStatus files={files} done={room.attachmentReceipts} visit={session.visit} say={setNews} />}
        {canSend && (attachmentLimits || files.length > 0) && <div className="ic-attachment-controls">
            {attachmentLimits && <input hidden type="file" multiple ref={picker} onChange={async event => {
                const selected = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (busy.current || !selected.length) return;
                if (files.length + selected.length > attachmentLimits.maxFilesPerMessage ||
                    selected.some(exceedsFileSize)) {
                    setFileError(true);
                    return;
                }
                setFileError(false);
                // Nothing can be sent or added until these are ready.
                busy.current = true;
                try {
                    const additions = await Promise.all(selected.map(draftAttachment));
                    update(current => changeDraftAttachments(current, [...(current.attachments ?? []), ...additions]));
                } finally {
                    busy.current = false;
                }
            }} />}
            {!attachmentLimits && <span role="alert">You can’t attach files in this channel. Remove them to send your message.</span>}
            {attachmentLimits && files.length > 0 && <Button size="small" disabled={!ready} onClick={submit}>Send with attachments</Button>}
            {attachmentLimits && (fileError || draftExceedsLimits) && <span role="alert">
                Choose up to {attachmentLimits.maxFilesPerMessage} nonempty {attachmentLimits.maxFilesPerMessage === 1 ? "file" : "files"},
                each no larger than {fileSizeLabel}.
            </span>}
            {files.filter(entry => entry.mayHoldLocation).map(({ file, nonce }) => <span key={nonce} role="alert">
                <bdi>{file.name}</bdi> may contain the place where it was recorded. Intercord can’t remove that from this file.
            </span>)}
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
        {canSend && sticker && <div className="ic-sticker-draft">
            <StickerPicture sticker={sticker} view={stickers ?? noStickers} size={48} />
            <Clickable className="ic-sticker-remove" aria-label={discordText("BGAQRd", `Remove attached ${sticker.name} sticker from message`, { name: sticker.name })} aria-disabled={sending} onClick={() => {
                chooseSticker();
                focusBox();
            }}><CloseIcon size="sm" color="currentColor" aria-hidden /></Clickable>
            {!stickers && <span role="alert">You can’t send stickers in this channel. Remove it to send your message.</span>}
        </div>}
        {canSend && <InviteWarning text={text} />}
        {canSend && <ErrorBoundary key={sentCount} fallback={() => null} onError={() => update(current => ({ ...current, plain: true }))}>
            {!draft.plain && <div className="ic-native-editor" inert={sending}>
                <DiscordComposer place={place} audience={audience} draft={draft} editor={nativeEditor} extra={Array.from(text).length - Array.from(wire).length} change={write}
                    submit={submit} attach={attach} buttons={buttons} />
            </div>}
        </ErrorBoundary>}
        {(!canSend || draft.plain) && <div className={input.channelTextArea}>
            <div className={classes("ic-editor", input.themedBackground, input.scrollableContainer)}>
                {canSend ? <>
                    {attach?.()}
                    <textarea ref={editor} rows={1} placeholder={`Message ${place}`} value={text}
                        aria-label={`Message ${place} ${audience}`} readOnly={sending}
                        onChange={e => write(e.target.value)}
                        onKeyDown={e => {
                            handleSubmitKey(e, submit);
                            if (e.key !== "Escape") e.stopPropagation();
                        }} />
                    {buttons?.()}
                    <Tooltip text="Send message">
                        {props => <Button {...props} variant="none" size="iconOnly" aria-label="Send message"
                            disabled={!ready} onClick={() => { editor.current?.focus(); submit(); }}>
                            <SendIcon color="currentColor" aria-hidden />
                        </Button>}
                    </Tooltip>
                </> : server.timedOutUntil !== undefined ? <TimeoutNotice until={server.timedOutUntil} />
                    : <span>{!server.canSend ? "This community is read-only."
                    : channel.type === "announcement" ? "You don’t have permission to post announcements here."
                        : "You don’t have permission to send messages in this channel."}</span>}
            </div>
        </div>}
        {canSend && (!session || remaining < 100) && <div className="ic-identity">
            {!session && <span>{sending ? "Sending" : "Posting"} publicly as <strong><bdi>{sender}</bdi></strong> · <bdi>{server.origin}</bdi></span>}
            {remaining < 100 && <span role="status">{remaining}</span>}
        </div>}
        <div className="ic-announcements ic-upload-news" role="status">{news}</div>
    </div>;
}
