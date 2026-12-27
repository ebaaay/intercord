import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy, findByPropsLazy } from "@webpack";
import { getIntlMessageFromHash as label } from "@utils/discord";
import { Clickable, i18n, Tooltip, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { MouseEvent } from "react";

import { attachmentApi } from "./api";
import { canAttach, canPost, type Member } from "./chat";
import { DEFAULT_ATTACHMENT_LIMITS } from "./attachment";
import { ReplyBar } from "./replyBar";
import { escapeFirst, handleSubmitKey } from "./messageKeys";
import { changeDraft, changeDraftAttachments, deliverDraft, type Draft, type DraftChange, type SendDraft, type Unsent } from "./draft";
import { draftAttachment } from "./imageMetadata";
import { limitRules } from "./rateLimit";
import { InviteWarning } from "./InviteWarning";
import { RateLimitNotice, useSecondsLeft } from "./RateLimitNotice";
import type { Room } from "./room";
import { UploadStatus } from "./UploadStatus";

const SendIcon = findExportedComponentLazy("SendMessageIcon");
const TextArea = findComponentByCodeLazy("editorClassName", "CHANNEL_TEXT_AREA");
const inputTypes = findByPropsLazy("GENERIC_RICH_TEXTAREA", "USER_PROFILE_REPLY");
const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");
const replyBar = findCssClassesLazy("clipContainer", "container", "replyBar", "text", "replyLabel", "actions");
const CloseIcon = findExportedComponentLazy("CircleXIcon");
const input = findCssClassesLazy("channelTextArea", "scrollableContainer", "themedBackground");

const unsentTexts: Record<Unsent, string> = {
    stopped: "This message wasn’t sent. It was kept with its files.",
    left: "This message wasn’t sent, because you left the channel during the upload. It was kept with its files.",
    failed: "A file couldn’t be uploaded, so this message wasn’t sent. It was kept with its files."
};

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

export function Composer({ room, people, draft, update, send, sent, clearSearch }: {
    clearSearch?: () => void;
    people: Member[]; room: Room; draft: Draft; update: (change: DraftChange) => void; send: SendDraft; sent: () => void;
}) {
    const { channel, server, session, ownership, ownershipChanged } = room;
    const sender = session?.memberLabel ?? "Lab guest";
    const audience = session ? "as " + sender : "publicly as Lab guest";
    const { text, failedNonce, refused, reply, limited } = draft;
    const rules = limitRules(room);
    const waitSeconds = useSecondsLeft(limited, rules);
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
    const panel = consentPanel ? "consent" : transferOpen ? "transfer" : undefined;
    const opener = useRef<HTMLElement | null>(null);
    useLayoutEffect(() => {
        const { activeElement, body } = document;
        if (panel) {
            // Each step disables or replaces the button that had focus.
            const inside = footer.current?.querySelector('[role="dialog"]');
            if (inside?.contains(activeElement)) return;
            if (activeElement !== body) opener.current = activeElement as HTMLElement;
            inside?.querySelector<HTMLElement>("select:enabled,button:enabled")?.focus();
        } else if (opener.current) {
            const target = opener.current;
            opener.current = null;
            if (activeElement !== body) return;
            // Consent hides its own button once it is recorded.
            if (target.isConnected && !target.matches(":disabled")) target.focus();
            else footer.current?.querySelector<HTMLElement>("[contenteditable=true],textarea")?.focus();
        }
    }, [panel, consentState, transferState]);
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
    const canSend = server.canSend && canPost(channel);
    const attachmentLimits = canSend && session && server.messageAttachments && attachmentApi && canAttach(channel)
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
        remaining >= 0 && !sending && !waitSeconds;
    async function submit() {
        if (!ready || busy.current) return false;
        busy.current = true;
        setFileError(false);
        setNews("");
        try {
            const delivered = await deliverDraft(draft, update, send, rules);
            // A failure has its own alert.
            setNews(delivered && files.length ? "Message sent." : "");
            if (!delivered) return false;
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

    const replying = canSend && !!reply && !sending;
    useLayoutEffect(() => {
        if (replying) return escapeFirst("reply", cancelReply);
    }, [replying, draft, update]);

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
    // Screen readers may keep quiet about a busy part, and an upload takes minutes.
    const waiting = sending && !files.length;
    return <footer className="ic-composer" ref={footer} tabIndex={-1} aria-busy={waiting || consentState === "submitting" || transferState === "submitting"} onKeyDownCapture={e => {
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
        {canSend && <RateLimitNotice limit={limited} seconds={waitSeconds} />}
        {canSend && failedNonce && !limited && !sending && <div className="ic-status" role="alert">
            {refused ? "This message wasn’t sent. The community refused it." : draft.unsent ? unsentTexts[draft.unsent] : "Couldn’t confirm delivery."} <Button size="small" onClick={submit} disabled={!ready}>Retry</Button>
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
            {attachmentLimits && <Button size="small" variant="secondary" disabled={sending || files.length >= attachmentLimits.maxFilesPerMessage}
                onClick={() => picker.current?.click()}>Attach files</Button>}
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
        {canSend && <InviteWarning text={text} />}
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
                </> : <span>{!server.canSend ? "This community is read-only."
                    : channel.type === "announcement" ? "You don’t have permission to post announcements here."
                        : "You don’t have permission to send messages in this channel."}</span>}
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
        <div className="ic-announcements ic-upload-news" role="status">{news}</div>
    </footer>;
}
