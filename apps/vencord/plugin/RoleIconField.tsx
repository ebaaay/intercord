// The icon of one role on the Roles page. It is a part of the page's draft, and
// Save sends it with the other changes.
import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";

import { discordText } from "./discordText";
import type { ExpressionAction, ExpressionResult } from "./expressions";
import { ReactionPicker } from "./Reactions";
import { RoleIcon } from "./RoleIcon";
import type { SettingsPageProps } from "./SettingsParts";
import { pictureTypes, smallPicture } from "./smallPicture";

export type IconDraft = Extract<ExpressionAction, { action: "roleIcon"; }>["icon"];

// Send the icon and say what went wrong. After an unclear answer, sending it again is safe.
export async function saveIcon(source: SettingsPageProps["source"], id: string, icon: IconDraft): Promise<string | undefined> {
    const role = source.current().roles?.find(role => role.id === id)?.discordId, emojis = source.expressions();
    const result: ExpressionResult = role && emojis ? await emojis.change({ action: "roleIcon", role, icon }) : { state: "gone" };
    switch (result.state) {
        case "saved": return undefined;
        case "denied": return "The server refused the role icon.";
        case "gone": return "The role icon wasn’t saved, because the role is gone.";
        case "invalid":
        case "large": return "The community couldn’t use this role icon. Choose another one.";
        case "busy": return "The role icon wasn’t saved, because the community is still working on other pictures. Try again in a few seconds.";
        case "limited": return `The role icon wasn’t saved. Try again in ${result.seconds} seconds.`;
        case "unauthorized": return "Your session has ended, so the role icon wasn’t saved.";
        default: return "Couldn’t confirm whether the role icon was saved. Save again to make sure.";
    }
}

export function RoleIconField({ id, source, server, disabled, tell, draft, choose, preparing }: Pick<SettingsPageProps, "source" | "server"> & {
    // The role, as the directory names it.
    id: string;
    disabled: boolean; tell: (text: string, urgent?: boolean) => void;
    // What was chosen, or undefined for the icon that the role has.
    draft?: IconDraft; choose: (icon?: IconDraft) => void;
    preparing: (busy: boolean) => void;
}) {
    const role = server.roles?.find(role => role.id === id), emojis = source.expressions();
    const capability = server.expressions?.roleIcons;
    const [picking, setPicking] = useState(false);
    const picker = useRef<HTMLInputElement>(null);
    const emojiButton = useRef<HTMLButtonElement>(null);
    const closed = useRef(false);
    useEffect(() => {
        closed.current = false;
        return () => { closed.current = true; };
    }, []);
    if (!role?.discordId || !emojis || !capability) return null;

    async function read(file: File) {
        preparing(true);
        const picture = await smallPicture(file).catch(() => ({ problem: "This file couldn’t be read." }));
        preparing(false);
        // Reset or another role came first.
        if (closed.current) return;
        if ("problem" in picture) return tell(picture.problem, true);
        choose({ data: picture.data });
    }
    const has = !!(role.icon || role.emoji), shown = draft === undefined ? has : draft !== null;
    return <section className="ic-settings-field" role="group" aria-labelledby="ic-role-icon">
        <strong id="ic-role-icon">Role icon</strong>
        <div className="ic-channel-buttons">
            <span className="ic-role-icon-now">{!shown ? "None"
                : draft && "data" in draft ? <img src={"data:image/png;base64," + draft.data} alt="New role icon" width={20} height={20} />
                    : <RoleIcon role={draft ? { ...role, icon: undefined, emoji: draft.emoji } : role} pictures={emojis.view().pictures} />}</span>
            <Button type="button" size="small" variant="secondary" disabled={disabled || !capability.change} onClick={() => picker.current?.click()}>{discordText("aBnIyR", "Choose Image")}</Button>
            <Button type="button" size="small" variant="secondary" disabled={disabled} ref={emojiButton} aria-haspopup="dialog" onClick={() => setPicking(true)}>Choose emoji</Button>
            {shown && <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label="Remove role icon" onClick={() => {
                // Without one on the host there is nothing to remove there.
                choose(has ? null : undefined);
                tell(has ? "The role icon will be removed when you save your changes." : "The new role icon was taken back.");
            }}>{discordText("N86XcP", "Remove")}</Button>}
        </div>
        {picking && !disabled && <ReactionPicker inDialog name="Choose emoji" choose={emoji => choose({ emoji })} close={() => {
            setPicking(false);
            emojiButton.current?.focus();
        }} />}
        <div className="ic-settings-help">
            {!capability.change && <span>This community’s host can’t take new pictures yet.</span>}
            <span>Shown beside the names of members in messages, if this is their highest role with an icon, and at the role’s group in the member list.</span>
        </div>
        <input hidden type="file" accept={[...pictureTypes, "image/gif"].join(",")} ref={picker} onChange={event => {
            const [file] = event.currentTarget.files ?? [];
            event.currentTarget.value = "";
            if (file) void read(file);
        }} />
    </section>;
}
