// The stickers in the server settings. As with emoji, each change counts at once.
// A new sticker and the words of one are written in a dialog of their own.
import { Button } from "@components/Button";
import type { RenderModalProps } from "@vencord/discord-types";
import { findByPropsLazy } from "@webpack";
import { closeModal, Modal, openModal, TextInput, useEffect, useRef, useState } from "@webpack/common";

import { cancel, discordText } from "./discordText";
import type { StickerView } from "./emojiList";
import { type ExpressionResult, MAX_STICKER_SIDE, MAX_STICKERS, type Sticker, type StickerWords, validStickerDescription, validStickerName } from "./expressions";
import { ReactionPicker } from "./Reactions";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";
import { pictureTypes, smallPicture } from "./smallPicture";
import { StickerPicture } from "./Stickers";

const unicode: { convertNameToSurrogate(name: string): string; convertSurrogateToName(emoji: string, colons: boolean): string; } = findByPropsLazy("convertNameToSurrogate");

// Discord's app stores the name of the related emoji, and another one may store the emoji itself.
function shownEmoji(tags: string) {
    try {
        return unicode.convertNameToSurrogate(tags) || tags;
    } catch {
        return tags;
    }
}
function emojiName(emoji: string) {
    try {
        return unicode.convertSurrogateToName(emoji, false) || emoji;
    } catch {
        return emoji;
    }
}

export function stickerNameFromFile(file: string) {
    return Array.from(file.replace(/\.[^.]*$/, "").replace(/[_-]+/g, " ").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, 30).join("").trim();
}

export function stickerResult(result: ExpressionResult, name: string): string {
    switch (result.state) {
        case "denied": return "You don’t have permission to do this. Nothing was changed.";
        case "unauthorized": return "Your session has ended, so nothing was changed.";
        case "gone": return `“${name}” was already deleted.`;
        case "full": return "This server has no free places for stickers. Delete one first.";
        case "invalid": return "The community couldn’t use these words or this picture. Nothing was changed.";
        case "large": return "This picture is too large for the community.";
        case "busy": return "The community is still working on other pictures. Try again in a few seconds.";
        case "limited": return `You are changing stickers too often. Try again in ${result.seconds} seconds.`;
        default: return result.state === "unclear" && result.unread
            ? `Couldn’t confirm the change to “${name}”. The list couldn’t be read again either, so it may be old. Reopen this page and check it before you try again.`
            : `Couldn’t confirm the change to “${name}”. The list shows what the community has now, so check it before you try again.`;
    }
}
// After these, trying the same again in the dialog makes no sense.
const over = new Set<ExpressionResult["state"]>(["saved", "gone", "unclear", "unauthorized", "denied"]);

interface Said { text: string; urgent: boolean; }

function DeleteSticker({ modal, sticker, view, remove }: { modal: RenderModalProps; sticker: Sticker; view: StickerView; remove: () => void; }) {
    return <Modal {...modal} role="alertdialog" title={discordText("+ZhGOk", "Delete Sticker")} actions={[
        { text: cancel(), variant: "secondary", onClick: modal.onClose },
        { text: discordText("N86XcP", "Remove"), variant: "critical-primary", onClick: () => { modal.onClose(); remove(); } }
    ]}>
        <StickerPicture sticker={sticker} view={view} size={96} />
        <p>Delete “<bdi>{sticker.name}</bdi>”? Messages that have it will show its name instead.</p>
    </Modal>;
}

// Without a sticker, this makes a new one.
export function StickerDialog({ modal, sticker, view, save, done }: {
    modal: RenderModalProps; sticker?: Sticker; view: StickerView;
    save: (words: StickerWords, data?: string) => Promise<ExpressionResult>;
    done: (said: Said) => void;
}) {
    const [name, setName] = useState(sticker?.name ?? ""), [tags, setTags] = useState(sticker?.tags ?? ""), [description, setDescription] = useState(sticker?.description ?? "");
    const [data, setData] = useState<string>();
    const [busy, setBusy] = useState<"reading" | "saving">();
    const [problem, setProblem] = useState<string>();
    const [picking, setPicking] = useState(false);
    const picker = useRef<HTMLInputElement>(null), emojiButton = useRef<HTMLButtonElement>(null), closed = useRef(false);
    useEffect(() => {
        closed.current = false;
        return () => { closed.current = true; };
    }, []);
    const words = { name: name.trim(), tags, description: description.trim() || null };
    const nameProblem = name && !validStickerName(words.name) ? "Use 2 to 30 characters without line breaks." : undefined;
    const textProblem = validStickerDescription(words.description) ? undefined : "Use 2 to 100 characters without line breaks, or none.";
    const changed = !sticker || words.name !== sticker.name || words.tags !== sticker.tags || words.description !== sticker.description;
    const ready = validStickerName(words.name) && !textProblem && !!tags && (!!sticker || !!data) && changed && !busy;

    async function read(file: File) {
        setBusy("reading");
        setProblem(undefined);
        const picture = await smallPicture(file, MAX_STICKER_SIDE).catch(() => ({ problem: "This file couldn’t be read." }));
        if (closed.current) return;
        setBusy(undefined);
        if ("problem" in picture) return setProblem(picture.problem);
        setData(picture.data);
        setName(now => now || stickerNameFromFile(file.name));
    }
    async function send() {
        if (!ready) return;
        setBusy("saving");
        setProblem(undefined);
        const result = await save(words, data);
        if (closed.current) return;
        setBusy(undefined);
        const text = result.state !== "saved" ? stickerResult(result, words.name) : sticker ? `Saved “${words.name}”.` : `Added “${words.name}”.`;
        // What was written stays, as long as it can still be used.
        if (!over.has(result.state)) return setProblem(text);
        modal.onClose();
        done({ text, urgent: result.state !== "saved" });
    }
    const src = data && "data:image/png;base64," + data;
    return <Modal {...modal} title={sticker ? discordText("tdhW5b", "Update Sticker") : discordText("O1REe1", "Upload Sticker")}
        notice={problem ? { message: problem, type: "critical" } : undefined} actions={[
            { text: cancel(), variant: "secondary", onClick: modal.onClose, disabled: busy === "saving" },
            { text: sticker ? "Save" : "Upload", variant: "primary", onClick: () => void send(), loading: busy === "saving", disabled: !ready }
        ]}>
        <div className="ic-sticker-form">
            <div className="ic-sticker-previews">
                {(["dark", "light"] as const).map(theme => <span key={theme} className={"ic-sticker-preview theme-" + theme}>
                    {sticker ? <StickerPicture sticker={sticker} view={view} size={112} /> : src && <img src={src} width={112} height={112}
                        alt={theme === "dark" ? discordText("qOsjZh", "Sticker preview on dark theme") : discordText("YC5NAI", "Sticker preview on light theme")} />}
                </span>)}
            </div>
            {!sticker && <section className="ic-settings-field">
                <div className="ic-channel-buttons"><Button type="button" variant="secondary" disabled={!!busy} aria-describedby="ic-sticker-file" onClick={() => picker.current?.click()}>{data ? "Choose another picture" : "Choose a picture"}</Button></div>
                <div id="ic-sticker-file" className="ic-settings-help">PNG, JPEG or WebP. Larger pictures are made smaller to fit 320x320. Animated ones and GIFs can’t be used.</div>
                <input hidden type="file" accept={[...pictureTypes, "image/gif"].join(",")} ref={picker} onChange={event => {
                    const [file] = event.currentTarget.files ?? [];
                    event.currentTarget.value = "";
                    if (file) void read(file);
                }} />
            </section>}
            <section className="ic-settings-field">
                <label htmlFor="ic-sticker-name">{discordText("0VRh6n", "Sticker Name")}</label>
                <TextInput id="ic-sticker-name" aria-label={discordText("0VRh6n", "Sticker Name")} value={name} maxLength={30} disabled={busy === "saving"} error={nameProblem} onChange={setName} />
            </section>
            <section className="ic-settings-field">
                <strong id="ic-sticker-emoji">Related emoji</strong>
                <div className="ic-channel-buttons">
                    {tags && <span>{shownEmoji(tags)}</span>}
                    <Button type="button" size="small" variant="secondary" disabled={busy === "saving"} ref={emojiButton} aria-haspopup="dialog" aria-describedby="ic-sticker-emoji ic-sticker-emoji-help"
                        onClick={() => setPicking(true)}>Choose emoji</Button>
                </div>
                <div id="ic-sticker-emoji-help" className="ic-settings-help">It helps people to find the sticker in the picker.</div>
                {picking && <ReactionPicker inDialog name="Choose emoji" choose={emoji => setTags(emojiName(emoji))} close={() => {
                    setPicking(false);
                    emojiButton.current?.focus();
                }} />}
            </section>
            <section className="ic-settings-field">
                <label htmlFor="ic-sticker-description">Description</label>
                <TextInput id="ic-sticker-description" aria-label="Description" value={description} maxLength={100} disabled={busy === "saving"} error={textProblem} onChange={setDescription} />
                <div className="ic-settings-help">Optional. A screen reader reads it with the name.</div>
            </section>
        </div>
    </Modal>;
}

export function StickersPage({ session, source, server, guard }: SettingsPageProps) {
    const lists = source.expressions(), stickers = lists?.stickers;
    const [view, setView] = useState(() => stickers?.view());
    const [busy, setBusy] = useState(false);
    const { status, tell } = useSettingsStatus();
    const closed = useRef(false), dialog = useRef<string | undefined>(undefined);
    const closeDialog = () => { if (dialog.current) closeModal(dialog.current); };
    useEffect(() => {
        closed.current = false;
        if (!stickers) return;
        const stop = stickers.subscribe(setView);
        setView(stickers.view());
        void stickers.refresh().then(read => { if (!read && !closed.current && !stickers.view().list) tell("Couldn’t load the stickers.", true); });
        return () => {
            closed.current = true;
            stop();
            // A dialog is outside the page, and goes with the right and the session.
            closeDialog();
        };
    }, [stickers]);
    const over = guard.ended || !!guard.revoked;
    useEffect(() => { if (over) closeDialog(); }, [over]);

    const { can, members } = server, list = view?.list;
    const own = members.find(({ id }) => id === session.memberId)?.discordId;
    const free = Math.max(0, MAX_STICKERS - (list?.length ?? 0)), takes = !!server.expressions?.stickers?.change, disabled = busy || over;
    const say = ({ text, urgent }: Said) => { if (!closed.current) tell(text, urgent); };
    const open = (render: (modal: RenderModalProps) => React.ReactNode) => {
        dialog.current = openModal(render, { onCloseCallback() { dialog.current = undefined; } });
    };
    // Only what was changed here. Somebody else may have changed the rest since the dialog opened.
    function edit(sticker: Sticker, words: StickerWords) {
        const now = stickers!.view().byId.get(sticker.id) ?? sticker;
        const word = <K extends keyof StickerWords>(key: K) => words[key] === sticker[key] ? now[key] : words[key];
        return lists!.change({ action: "editSticker", id: sticker.id, words: { name: word("name"), tags: word("tags"), description: word("description") } });
    }
    async function remove(sticker: Sticker) {
        setBusy(true);
        const result = await lists!.change({ action: "deleteSticker", id: sticker.id });
        if (closed.current) return;
        setBusy(false);
        tell(result.state === "saved" ? `Deleted “${sticker.name}”.` : stickerResult(result, sticker.name), result.state !== "saved" && result.state !== "gone");
    }

    return <SettingsForm guard={guard} status={status} dirty={false} saving={false} onSave={() => {}} onReset={() => {}}>
        <h2>{discordText("nf1s3u", "Stickers")}</h2>
        <p>Add up to {MAX_STICKERS} custom stickers that anyone can use in this server.</p>
        {can?.createExpressions && <section className="ic-settings-field">
            <div className="ic-channel-buttons"><Button type="button" disabled={disabled || !takes || !list || !free} aria-describedby="ic-stickers-help"
                onClick={() => open(modal => <StickerDialog modal={modal} view={view!} done={say} save={(words, data) => lists!.change({ action: "addSticker", words, data: data! })} />)}>{discordText("O1REe1", "Upload Sticker")}</Button></div>
            <div id="ic-stickers-help" className="ic-settings-help">
                {!takes && <span>This community’s host can’t take new pictures yet.</span>}
                {list && !free && <span>{discordText("IuvV5+", "No sticker slots available")}</span>}
            </div>
        </section>}
        {list ? <>
            <h3>Stickers — {free} {free === 1 ? "slot" : "slots"} available</h3>
            {!list.length && <p>There are no stickers yet.</p>}
            <ul className="ic-sticker-list" aria-label="Stickers">
                {list.map(sticker => {
                    const editable = !!can?.manageExpressions || !!can?.createExpressions && !!own && sticker.user?.id === own;
                    const uploader = sticker.user && (members.find(({ discordId }) => discordId === sticker.user?.id)?.name ?? sticker.user.name);
                    return <li key={sticker.id} className="ic-sticker-row">
                        <StickerPicture sticker={sticker} view={view!} size={96} />
                        <div>
                            <strong><bdi>{sticker.name}</bdi></strong> <span>{shownEmoji(sticker.tags)}</span>
                            {sticker.description && <p><bdi>{sticker.description}</bdi></p>}
                            {uploader && <span className="ic-emoji-by">{discordText("85qMS/", "Uploaded By")} <bdi>{uploader}</bdi></span>}
                        </div>
                        {editable && <div className="ic-channel-buttons">
                            <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label={`Edit ${sticker.name}`}
                                onClick={() => open(modal => <StickerDialog modal={modal} sticker={sticker} view={view!} done={say} save={words => edit(sticker, words)} />)}>Edit</Button>
                            <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label={`Remove ${sticker.name}`}
                                onClick={() => open(modal => <DeleteSticker modal={modal} sticker={sticker} view={view!} remove={() => void remove(sticker)} />)}>{discordText("N86XcP", "Remove")}</Button>
                        </div>}
                    </li>;
                })}
            </ul>
        </> : <Button type="button" variant="secondary" disabled={disabled} onClick={() => void stickers?.refresh()}>Reload stickers</Button>}
    </SettingsForm>;
}
