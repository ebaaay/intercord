// The custom emoji in the server settings. As in Discord, each change counts at
// once, and there is nothing to save.
import { Button } from "@components/Button";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, React, TextInput, useEffect, useRef, useState } from "@webpack/common";

import { CustomEmoji } from "./CustomEmoji";
import { cancel, discordText } from "./discordText";
import type { EmojiView } from "./emojiList";
import { type CustomEmoji as Emoji, type ExpressionResult, MAX_EMOJI, validEmojiName } from "./expressions";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";
import { pictureTypes, smallPicture } from "./smallPicture";

const nameRule = "Use 2 to 32 letters, digits or underscores.";

// As Discord names a new emoji after its file.
export function nameFromFile(file: string) {
    return file.replace(/\.[^.]*$/, "").replace(/\W/g, "").slice(0, 32).padEnd(2, "_");
}

export function changeText(result: ExpressionResult, name: string): string {
    switch (result.state) {
        case "denied": return "You don’t have permission to do this. Nothing was changed.";
        case "unauthorized": return "Your session has ended, so nothing was changed.";
        case "gone": return `:${name}: was already deleted.`;
        case "full": return "This server has no free places for emoji. Delete one first.";
        case "invalid": return "The community couldn’t use this name or picture. Nothing was changed.";
        case "large": return "This picture is too large for the community.";
        case "busy": return "The community is still working on other pictures. Try again in a few seconds.";
        case "limited": return `You are changing emoji too often. Try again in ${result.seconds} seconds.`;
        default: return result.state === "unclear" && result.unread
            ? `Couldn’t confirm the change to :${name}:. The list couldn’t be read again either, so it may be old. Reopen this page and check it before you try again.`
            : `Couldn’t confirm the change to :${name}:. The list shows what the community has now, so check it before you try again.`;
    }
}

function DeleteEmoji({ modal, emoji, view, remove }: { modal: RenderModalProps; emoji: Emoji; view: EmojiView; remove: () => void; }) {
    return <Modal {...modal} role="alertdialog" title={discordText("c3dK2L", "Delete Emoji")} actions={[
        { text: cancel(), variant: "secondary", onClick: modal.onClose },
        { text: discordText("N86XcP", "Remove"), variant: "critical-primary", onClick: () => { modal.onClose(); remove(); } }
    ]}>
        <p className="ic-emoji-question"><CustomEmoji id={emoji.id} name={emoji.name} view={view} /> Delete :{emoji.name}:? Messages that have it will show its name instead.</p>
    </Modal>;
}

function EmojiRow({ emoji, view, editable, disabled, uploader, rename, remove }: {
    emoji: Emoji; view: EmojiView; editable: boolean; disabled: boolean; uploader?: string;
    rename: (name: string) => Promise<void>; remove: () => void;
}) {
    // Only while somebody edits it. Otherwise it is what the community has.
    const [typed, setTyped] = useState<string>();
    const value = typed ?? emoji.name, problem = typed !== undefined && !validEmojiName(typed);
    async function commit() {
        if (typed === undefined) return;
        if (problem || typed === emoji.name) return setTyped(undefined);
        await rename(typed);
        setTyped(undefined);
    }
    return <li className="ic-emoji-row">
        <CustomEmoji id={emoji.id} name={emoji.name} view={view} />
        {editable ? <TextInput aria-label={`Name of :${emoji.name}:`} value={value} maxLength={32} disabled={disabled} error={problem ? nameRule : undefined}
            onChange={setTyped} onBlur={() => void commit()} onKeyDown={(event: React.KeyboardEvent) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    void commit();
                } else if (event.key === "Escape" && typed !== undefined) {
                    // Only the edit ends, not the window.
                    event.preventDefault();
                    event.stopPropagation();
                    setTyped(undefined);
                }
            }} /> : <span>:{emoji.name}:</span>}
        <span>{uploader && <><span className="ic-emoji-by">{discordText("85qMS/", "Uploaded By")} </span><bdi>{uploader}</bdi></>}</span>
        {editable ? <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label={`${discordText("N86XcP", "Remove")} :${emoji.name}:`} onClick={remove}>{discordText("N86XcP", "Remove")}</Button> : <span />}
    </li>;
}

export function EmojiPage({ session, source, server, guard }: SettingsPageProps) {
    const emojis = source.expressions();
    const [view, setView] = useState(() => emojis?.view());
    const [busy, setBusy] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    const picker = useRef<HTMLInputElement>(null);
    const closed = useRef(false);
    useEffect(() => {
        closed.current = false;
        if (!emojis) return;
        const stop = emojis.subscribe(setView);
        setView(emojis.view());
        void emojis.refresh().then(read => { if (!read && !closed.current && !emojis.view().list) tell("Couldn’t load the emoji.", true); });
        return () => {
            closed.current = true;
            stop();
        };
    }, [emojis]);

    const { can, members } = server, list = view?.list;
    const own = members.find(({ id }) => id === session.memberId)?.discordId;
    const free = Math.max(0, MAX_EMOJI - (list?.filter(({ animated }) => !animated).length ?? 0));
    const disabled = busy || guard.ended || !!guard.revoked;
    const takes = !!server.expressions?.emoji?.change;

    async function change(run: () => Promise<[text: string, urgent: boolean]>) {
        if (disabled) return;
        setBusy(true);
        const [text, urgent] = await run();
        if (closed.current) return;
        setBusy(false);
        tell(text, urgent);
    }
    const upload = (files: File[]) => change(async () => {
        const added: string[] = [];
        const said = (problem?: string): [string, boolean] => [[added.length && `Added ${added.join(", ")}.`, problem].filter(Boolean).join(" "), !!problem];
        for (const [at, file] of files.entries()) {
            const name = nameFromFile(file.name);
            note(files.length > 1 ? `Uploading ${at + 1} of ${files.length}…` : `Uploading :${name}:…`);
            const picture = await smallPicture(file).catch(() => ({ problem: "This file couldn’t be read." }));
            if (closed.current) return said();
            if ("problem" in picture) return said(`${file.name}: ${picture.problem}`);
            const result = await emojis!.change({ action: "add", name, data: picture.data });
            if (result.state !== "saved") return said(changeText(result, name));
            added.push(`:${name}:`);
        }
        return said();
    });
    const rename = (emoji: Emoji, name: string) => change(async () => {
        const result = await emojis!.change({ action: "rename", id: emoji.id, name });
        return result.state === "saved" ? [`Renamed :${emoji.name}: to :${name}:.`, false] : [changeText(result, emoji.name), true];
    });
    const remove = (emoji: Emoji) => change(async () => {
        const result = await emojis!.change({ action: "delete", id: emoji.id });
        return result.state === "saved" ? [`Deleted :${emoji.name}:.`, false] : [changeText(result, emoji.name), result.state !== "gone"];
    });

    return <SettingsForm guard={guard} status={status} dirty={false} saving={false} onSave={() => {}} onReset={() => {}}>
        <h2>Emoji</h2>
        <p>Add up to {MAX_EMOJI} custom emoji that anyone can use in this server.</p>
        {can?.createExpressions && <section className="ic-settings-field">
            <div className="ic-channel-buttons"><Button type="button" disabled={disabled || !takes || !list || !free} aria-describedby="ic-emoji-help"
                onClick={() => picker.current?.click()}>{discordText("DU0dy/", "Upload Emoji")}</Button></div>
            <div id="ic-emoji-help" className="ic-settings-help">
                {!takes && <span>This community’s host can’t take new pictures yet.</span>}
                <span>PNG, JPEG or WebP. Larger pictures are made smaller to fit 128x128. Animated ones and GIFs can’t be used.</span>
                <span>The file’s name becomes the emoji’s name. You can change it below.</span>
            </div>
            <input hidden type="file" multiple accept={[...pictureTypes, "image/gif"].join(",")} ref={picker} onChange={event => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (files.length) void upload(files);
            }} />
        </section>}
        {list ? <>
            <h3>Emoji — {free} {free === 1 ? "slot" : "slots"} available</h3>
            {!list.length && <p>{discordText("lxsmBd", "No Emoji")}</p>}
            <ul className="ic-emoji-list" aria-label="Emoji">
                {list.map(emoji => <EmojiRow key={emoji.id} emoji={emoji} view={view!} disabled={disabled}
                    editable={!!can?.manageExpressions || !!can?.createExpressions && !!own && emoji.user?.id === own}
                    uploader={emoji.user && (members.find(({ discordId }) => discordId === emoji.user?.id)?.name ?? emoji.user.name)}
                    rename={name => rename(emoji, name)}
                    remove={() => openModal(modal => <DeleteEmoji modal={modal} emoji={emoji} view={view!} remove={() => void remove(emoji)} />)} />)}
            </ul>
        </> : <Button type="button" variant="secondary" disabled={disabled} onClick={() => void emojis?.refresh()}>Reload emoji</Button>}
    </SettingsForm>;
}
