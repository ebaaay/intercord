// The banner on the Overview page of the server settings. It is a part of the
// page's draft, and Save sends it after the other changes.
import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";

import { useBanner } from "./useBanner";
import type { BannerPicture, ExpressionResult } from "./expressions";
import type { Said } from "./IconField";
import type { SettingsPageProps } from "./SettingsParts";
import { pictureTypes, widePicture } from "./smallPicture";

const kept = " Yours was not saved and is still here.";
const failures: Partial<Record<ExpressionResult["state"], string>> = {
    denied: "You can no longer change the banner, so it was not saved.",
    unauthorized: "Your session has ended, so the banner was not saved.",
    invalid: "The community couldn’t use this banner." + kept + " Choose another one.",
    large: "This banner is too large for the community." + kept + " Choose another one.",
    busy: "The community is still working on other pictures." + kept + " Try again in a few seconds."
};

// Null removes it. `seen` is the one that it was chosen to replace.
interface Draft { picture: BannerPicture | null; seen: string | null; }

export function useBannerDraft({ source, server, onSaved }: Pick<SettingsPageProps, "source" | "server" | "onSaved">) {
    const [draft, setDraft] = useState<Draft>();
    // This member's last change, until the directory says something new.
    const [own, setOwn] = useState<{ hash: string | null; turn: number; }>();
    // Whether the last try may have been saved.
    const unclear = useRef(false), choice = useRef<object>(undefined);
    const listed = server.banner ?? null;
    // Counts what the directory says. An old banner that comes back is news too.
    const directory = useRef({ listed, turn: 0 });
    if (directory.current.listed !== listed) directory.current = { listed, turn: directory.current.turn + 1 };
    const { turn } = directory.current, current = own?.turn === turn ? own.hash : listed;
    const latest = useRef({ draft, current, turn });
    latest.current = { draft, current, turn };

    async function save(): Promise<Said | undefined> {
        const { draft: sending, turn } = latest.current, lists = source.expressions();
        if (!sending) return;
        const result: ExpressionResult = lists ? await lists.change({ action: "banner", picture: sending.picture }) : { state: "unauthorized" };
        if (result.state === "saved") {
            unclear.current = false;
            setOwn({ hash: result.banner ?? null, turn });
            // Something may have been chosen while this was on its way.
            setDraft(now => now && now !== sending ? { ...now, seen: result.banner ?? null } : undefined);
            onSaved();
            return { text: "Saved.", saved: true };
        }
        if (result.state === "limited") return { text: `You are changing the banner too often.${kept} Try again in ${result.seconds} seconds.` };
        const text = failures[result.state];
        if (!text) {
            unclear.current = true;
            onSaved();
            return { text: "Couldn’t confirm whether the banner was saved. Save again to make sure." };
        }
        return { text, ended: result.state === "denied" || result.state === "unauthorized" ? result.state : undefined };
    }
    return {
        draft, current, choice, save,
        dirty: !!draft && (draft.picture !== null || current !== null || unclear.current),
        theirs: !!draft && current !== draft.seen && !unclear.current,
        choose: (picture: BannerPicture | null) => setDraft(now => ({ picture, seen: now ? now.seen : latest.current.current })),
        // True if the last try may have been saved after all.
        reset() {
            const unsure = unclear.current;
            unclear.current = false;
            choice.current = undefined;
            setDraft(undefined);
            if (unsure) onSaved();
            return unsure;
        }
    };
}

export function BannerField({ banner, source, server, readOnly, tell, note }: Pick<SettingsPageProps, "source" | "server"> & {
    banner: ReturnType<typeof useBannerDraft>;
    readOnly?: boolean; tell: (text: string, urgent?: boolean) => void; note: (text?: string) => void;
}) {
    const { draft, current, choice, theirs } = banner;
    const shown = useBanner(source.expressions()?.view().pictures, current);
    const picker = useRef<HTMLInputElement>(null);
    useEffect(() => () => { choice.current = undefined; }, []);

    async function choose(file: File) {
        const mine = choice.current = {};
        note("Preparing the banner…");
        const result = await widePicture(file).catch(() => ({ problem: "This file couldn’t be read." }));
        if (choice.current !== mine) return;
        if ("problem" in result) return tell(result.problem, true);
        banner.choose(result.picture);
        note("The new banner is ready. Save your changes to use it.");
    }
    const change = server.expressions?.banner?.change, none = draft ? draft.picture === null : current === null;
    const src = draft ? draft.picture && `data:${draft.picture.type};base64,${draft.picture.data}` : shown?.src;
    return <section className="ic-settings-field" role="group" aria-labelledby="ic-settings-banner">
        <strong id="ic-settings-banner">Server banner</strong>
        <div className="ic-settings-icon">
            <span className="ic-banner-preview" role="img" aria-label={none ? "No server banner" : draft ? "Preview of the new server banner" : "Current server banner"}>
                {!none && src && <img src={src} alt="" />}
                {!none && <span className="ic-banner-name">{server.name}</span>}
            </span>
            <div>
                <div className="ic-channel-buttons">
                    <Button type="button" disabled={readOnly || !change} aria-describedby="ic-settings-banner-help" onClick={() => picker.current?.click()}>Upload Banner</Button>
                    {!none && <Button type="button" variant="secondary" disabled={readOnly} aria-label="Remove server banner" onClick={() => {
                        choice.current = undefined;
                        banner.choose(null);
                        // This button has gone, so the focus moves on.
                        tell("The banner will be removed when you save your changes.");
                    }}>Remove</Button>}
                </div>
                <div id="ic-settings-banner-help" className="ic-settings-help">
                    {!change && <span>This community’s host can’t take new pictures yet.</span>}
                    <span>Shown at the top of the channel list. We recommend at least 960x540. Only the middle in the shape 16:9 is used.</span>
                </div>
            </div>
            <input hidden type="file" aria-label="Banner file" accept={[...pictureTypes, "image/gif"].join(",")} ref={picker} onChange={event => {
                const [file] = event.currentTarget.files ?? [];
                event.currentTarget.value = "";
                if (file) void choose(file);
            }} />
        </div>
        <div role="status" className="ic-settings-theirs">
            {theirs && (current ? "Someone else changed the banner in the meantime. Saving replaces it." : "Someone else removed the banner in the meantime.")}
        </div>
    </section>;
}
