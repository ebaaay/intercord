// The community's picture on the Overview page of the server settings.
import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";

import { readAttachmentFile } from "./attachment";
import { CommunityIcon, loadIconNow, useLoadedIcon } from "./CommunityIcon";
import type { SettingsPageProps } from "./SettingsParts";

const SIDE = 512;
const types = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"];
// Nothing of the file itself is sent. These only spare this computer: a small
// file can unpack to gigabytes. Large phone photos have 108 million pixels.
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 120_000_000;

export interface Said { text: string; saved?: boolean; ended?: "denied" | "unauthorized"; }
// Null removes the picture. `seen` is the one that it was chosen to replace.
interface Draft { data: string | null; seen: string | null; }
// A change that was sent, and in which turn of the directory. If it is unclear
// whether it was stored, sending exactly this again is safe.
interface Attempt { id: string; from: string | null; data: string | null; turn: number; unclear?: boolean; }

// An image element reads the sides without unpacking the pixels.
async function pixelsOf(file: Blob) {
    const image = new Image(), url = URL.createObjectURL(file);
    try {
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = reject;
            image.src = url;
        });
        return image.naturalWidth * image.naturalHeight;
    } finally {
        URL.revokeObjectURL(url);
    }
}

// The middle square, drawn again. Metadata, other frames and everything outside
// the square stay on this computer.
export async function squarePicture(file: Blob) {
    const picture = await createImageBitmap(file);
    try {
        const { width, height } = picture;
        const side = Math.min(width, height), size = Math.min(side, SIDE);
        const canvas = new OffscreenCanvas(size, size);
        const context = canvas.getContext("2d")!;
        context.imageSmoothingQuality = "high";
        context.drawImage(picture, Math.floor((width - side) / 2), Math.floor((height - side) / 2), side, side, 0, 0, size, size);
        return await readAttachmentFile(await canvas.convertToBlob({ type: "image/png" }));
    } finally {
        picture.close();
    }
}

const kept = " Yours was not saved and is still here.";
const failures = {
    conflict: "The server icon was changed in the meantime." + kept + " Compare them, then save again to replace the newer one.",
    invalid: "The community couldn’t use this picture." + kept + " Try again or choose another one.",
    large: "This picture is too large for the community." + kept + " Choose another one.",
    busy: "The community is still working on other pictures." + kept + " Try again in a few seconds.",
    unavailable: "The community can’t change its server icon right now. Yours is still here. Try again later. Nothing is saved twice.",
    indeterminate: "Couldn’t confirm whether the server icon was saved. Save again to check. Nothing is saved twice.",
    denied: "You can no longer change the server icon, so it was not saved.",
    unauthorized: "Your session has ended, so the server icon was not saved."
};

export function useIconDraft({ session, server, onSaved }: Pick<SettingsPageProps, "session" | "server" | "onSaved">) {
    const [draft, setDraft] = useState<Draft>();
    // This member's last change. The directory takes a moment to say the same.
    const [own, setOwn] = useState<{ hash: string | null; data: string | null; turn: number; }>();
    const attempt = useRef<Attempt>(undefined);
    const listed = server.communityIcon?.hash ?? null;
    // Counts what the directory says. An old picture that comes back is news too.
    const directory = useRef({ listed, turn: 0 });
    if (directory.current.listed !== listed) directory.current = { listed, turn: directory.current.turn + 1 };
    const { turn } = directory.current;
    const current = own?.turn === turn ? own.hash : listed;
    const latest = useRef({ draft, current, turn });
    latest.current = { draft, current, turn };
    // The file that is being read. Only the last choice counts.
    const choice = useRef<object>(undefined);

    async function save(): Promise<Said | undefined> {
        const { draft: sending, current: from, turn } = latest.current;
        if (!sending) return;
        const { data } = sending, last = attempt.current;
        const sent: Attempt = last && last.data === data && (last.unclear || last.from === from) ? last
            : { id: crypto.randomUUID(), from, data, turn };
        attempt.current = sent;
        const result = await session.changeIcon(sent.from, data, sent.id).catch(() => ({ state: "indeterminate" as const }));
        if (result.state === "saved") {
            attempt.current = undefined;
            const { icon } = result;
            setOwn({ hash: icon, data, turn: sent.turn });
            // Something may have been chosen while this was on its way.
            setDraft(now => now && now !== sending ? { ...now, seen: icon } : undefined);
            if (icon) loadIconNow(icon);
            onSaved();
            return { text: "Saved.", saved: true };
        }
        if (result.state === "limited") {
            return { text: `You are changing the server icon too often.${kept} Try again in ${result.seconds} seconds.` };
        }
        if (result.state === "indeterminate" || result.state === "unavailable") sent.unclear = true;
        else if (result.state !== "busy") attempt.current = undefined;
        // Then the community has another picture than this member's last one.
        if (result.state === "conflict") setOwn(undefined);
        // The directory says which picture the community has now.
        if (sent.unclear || result.state === "conflict") onSaved();
        const ended = result.state === "denied" || result.state === "unauthorized" ? result.state : undefined;
        return { text: failures[result.state], ended };
    }

    return {
        draft, own, current, choice, save,
        dirty: !!draft && (draft.data !== null || current !== null || !!attempt.current?.unclear),
        // A newer picture that this draft would replace. If it is unclear whether
        // the draft itself was saved, the newer one may be the draft.
        theirs: !!draft && current !== draft.seen && !(attempt.current?.unclear && attempt.current.data === draft.data),
        // Another choice does not mean that the newer picture was seen.
        choose: (data: string | null) => setDraft(now => ({ data, seen: now ? now.seen : latest.current.current })),
        // True if the last try may have been saved after all.
        reset() {
            const unclear = !!attempt.current?.unclear;
            attempt.current = choice.current = undefined;
            setDraft(undefined);
            if (unclear) onSaved();
            return unclear;
        }
    };
}

export function IconField({ icon, source, server, readOnly, tell, note }: Pick<SettingsPageProps, "source" | "server"> & {
    icon: ReturnType<typeof useIconDraft>;
    readOnly?: boolean;
    tell: (text: string, urgent?: boolean) => void;
    note: (text?: string) => void;
}) {
    const { draft, own, current, choice, theirs } = icon;
    const address = source.address ?? "";
    const loaded = useLoadedIcon(address);
    const picker = useRef<HTMLInputElement>(null);
    useEffect(() => () => { choice.current = undefined; }, []);
    useEffect(() => { if (theirs && current) loadIconNow(current); }, [theirs, current]);

    async function choose(file: File) {
        const mine = choice.current = {};
        if (!types.includes(file.type)) return tell("Choose a PNG, JPEG, GIF, WebP or AVIF picture.", true);
        if (file.size > MAX_FILE_BYTES) return tell("Choose a picture of at most 20 MB.", true);
        note("Preparing the picture…");
        const pixels = await pixelsOf(file).catch(() => 0);
        if (choice.current !== mine) return;
        if (pixels > MAX_PIXELS) return tell("This picture has too many pixels. Choose one of at most 120 megapixels, such as 12,000 x 10,000.", true);
        const data = pixels ? await squarePicture(file).catch(() => undefined) : undefined;
        if (choice.current !== mine) return;
        if (!data) return tell("This picture couldn’t be opened. Choose another one.", true);
        icon.choose(data);
        note("The new server icon is ready. Save your changes to use it.");
    }

    const change = server.communityIcon?.change;
    // After a save, the chosen picture stands in until the community's copy is here.
    const waiting = own?.data && current === own.hash && loaded !== own.hash ? own.data : undefined;
    const preview = draft ? draft.data : waiting;
    const none = draft ? draft.data === null : current === null;
    return <section className="ic-settings-field" role="group" aria-labelledby="ic-settings-icon">
        <strong id="ic-settings-icon">Server icon</strong>
        <div className="ic-settings-icon">
            <span className="ic-settings-picture" role="img"
                aria-label={none ? "No server icon" : draft ? "Preview of the new server icon" : "Current server icon"}>
                {preview ? <img className="ic-community-picture" src={"data:image/png;base64," + preview} alt="" />
                    : <CommunityIcon address={none ? "" : address} name={server.name} host={server} />}
            </span>
            <div>
                <div className="ic-channel-buttons">
                    <Button type="button" disabled={readOnly || !change} aria-describedby="ic-settings-icon-help"
                        onClick={() => picker.current?.click()}>Upload Image</Button>
                    {!none && <Button type="button" variant="secondary" disabled={readOnly} aria-label="Remove server icon" onClick={() => {
                        choice.current = undefined;
                        icon.choose(null);
                        // This button has gone, so the focus moves on.
                        tell("The server icon will be removed when you save your changes.");
                    }}>Remove</Button>}
                </div>
                <div id="ic-settings-icon-help" className="ic-settings-help">
                    {!change && <span>This community’s host can’t take new pictures yet.</span>}
                    <span>We recommend an image of at least 512x512. Only its middle square is used.</span>
                    <span>Anyone who knows this community’s address can see the icon.</span>
                </div>
            </div>
            <input hidden type="file" accept={types.join(",")} ref={picker} onChange={event => {
                const [file] = event.currentTarget.files ?? [];
                // Choosing the same file again must count too.
                event.currentTarget.value = "";
                if (file) void choose(file);
            }} />
        </div>
        <div role="status" className="ic-settings-theirs">
            {theirs && <>{current ? "The server icon was changed to:" : "The server icon was removed."}
                {current && loaded === current && <span role="img" aria-label="The newer server icon">
                    <CommunityIcon address={address} name={server.name} host={server} />
                </span>}</>}
        </div>
    </section>;
}
