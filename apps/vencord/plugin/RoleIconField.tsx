// The icon of one role on the Roles page. Unlike the other fields it counts at
// once, because it has its own request.
import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";

import { discordText } from "./discordText";
import { changeText } from "./EmojiPage";
import type { ExpressionAction } from "./expressions";
import { ReactionPicker } from "./Reactions";
import { RoleIcon } from "./RoleIcon";
import type { SettingsPageProps } from "./SettingsParts";
import { pictureTypes, smallPicture } from "./smallPicture";

type Icon = Extract<ExpressionAction, { action: "roleIcon"; }>["icon"];

export function RoleIconField({ id, source, server, locked, tell, note, onSaved }: Pick<SettingsPageProps, "source" | "server" | "onSaved"> & {
    // The role, as the directory names it.
    id: string;
    locked: boolean; tell: (text: string, urgent?: boolean) => void; note: (text?: string) => void;
}) {
    const role = server.roles?.find(role => role.id === id), emojis = source.expressions(), discordId = role?.discordId;
    const capability = server.expressions?.roleIcons;
    const [busy, setBusy] = useState(false);
    const [picking, setPicking] = useState(false);
    const picker = useRef<HTMLInputElement>(null);
    const emojiButton = useRef<HTMLButtonElement>(null);
    const closed = useRef(false);
    useEffect(() => {
        closed.current = false;
        return () => { closed.current = true; };
    }, []);
    if (!role || !emojis || !discordId || !capability) return null;
    const disabled = locked || busy;

    async function set(make: () => Promise<{ icon: Icon; } | { problem: string; }>) {
        if (disabled) return;
        setBusy(true);
        const wanted = await make();
        if (closed.current) return;
        if ("problem" in wanted) {
            setBusy(false);
            return tell(wanted.problem, true);
        }
        note("Changing the role icon…");
        const result = await emojis!.change({ action: "roleIcon", role: discordId!, icon: wanted.icon });
        // The directory has the new icon, and the present one after an unclear answer.
        if (result.state === "saved" || result.state === "unclear" || result.state === "gone") onSaved();
        if (closed.current) return;
        setBusy(false);
        if (result.state === "saved") return tell(wanted.icon ? "The role icon was changed." : "The role icon was removed.");
        tell(result.state === "gone" ? "This role was deleted." : result.state === "unclear"
            ? "Couldn’t confirm the change. The icon shown here is the one that the community has now." : changeText(result, role!.name), true);
    }
    return <section className="ic-settings-field" role="group" aria-labelledby="ic-role-icon">
        <strong id="ic-role-icon">Role icon</strong>
        <div className="ic-channel-buttons">
            <span className="ic-role-icon-now">{role.icon || role.emoji ? <RoleIcon role={role} pictures={emojis.view().pictures} /> : "None"}</span>
            <Button type="button" size="small" variant="secondary" disabled={disabled || !capability.change} onClick={() => picker.current?.click()}>{discordText("aBnIyR", "Choose Image")}</Button>
            <Button type="button" size="small" variant="secondary" disabled={disabled} ref={emojiButton} aria-haspopup="dialog" onClick={() => setPicking(true)}>Choose emoji</Button>
            {(role.icon || role.emoji) && <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label="Remove role icon"
                onClick={() => void set(async () => ({ icon: null }))}>{discordText("N86XcP", "Remove")}</Button>}
        </div>
        {picking && !disabled && <ReactionPicker inDialog name="Choose emoji" choose={emoji => void set(async () => ({ icon: { emoji } }))} close={() => {
            setPicking(false);
            emojiButton.current?.focus();
        }} />}
        <div className="ic-settings-help">
            {!capability.change && <span>This community’s host can’t take new pictures yet.</span>}
            <span>Shown beside the names of members whose highest role with an icon is this one. A change counts at once.</span>
        </div>
        <input hidden type="file" accept={[...pictureTypes, "image/gif"].join(",")} ref={picker} onChange={event => {
            const [file] = event.currentTarget.files ?? [];
            event.currentTarget.value = "";
            if (file) void set(async () => {
                const picture = await smallPicture(file).catch(() => ({ problem: "This file couldn’t be read." }));
                return "data" in picture ? { icon: { data: picture.data } } : picture;
            });
        }} />
    </section>;
}
