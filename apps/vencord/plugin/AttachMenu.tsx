import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { Clickable, Menu, Popout, useRef, useState } from "@webpack/common";

import { discordText } from "./discordText";

const PlusIcon = findExportedComponentLazy("PlusMediumIcon");
const UploadIcon = findExportedComponentLazy("FileUpIcon");
const PollsIcon = findExportedComponentLazy("PollsIcon");

// The plus button of Discord's message box where there is more to add than files.
export function AttachMenu({ className, disabled, full, upload, createPoll }: {
    // full: the message has as many files as it can.
    className?: string; disabled: boolean; full?: boolean; upload?: () => void; createPoll: () => void;
}) {
    const [open, setOpen] = useState(false);
    const button = useRef<HTMLDivElement>(null);
    const close = () => setOpen(false);
    const label = discordText("d56gCa", "More message options");
    return <Popout targetElementRef={button} position="top" align="left" animation={Popout.Animation.NONE} shouldShow={open && !disabled} onRequestClose={close}
        renderPopout={() => <Menu.Menu navId="intercord-attach" aria-label={label} onClose={close}>
            <Menu.MenuGroup>
                {upload && <Menu.MenuItem id="upload-file" label={discordText("d3+iYs", "Upload a File")} icon={UploadIcon} leadingAccessory={{ type: "icon", icon: UploadIcon }} disabled={full} action={upload} />}
                <Menu.MenuItem id="poll" label={discordText("Flr51u", "Create Poll")} icon={PollsIcon} leadingAccessory={{ type: "icon", icon: PollsIcon }} action={createPoll} />
            </Menu.MenuGroup>
        </Menu.Menu>}>
        {() => <Clickable innerRef={button} className={classes("ic-attach", className)} aria-label={label} aria-haspopup="menu" aria-expanded={open} aria-disabled={disabled}
            onClick={() => { if (!disabled) setOpen(shown => !shown); }}
            onDoubleClick={() => {
                close();
                if (!disabled) upload?.();
            }}>
            <PlusIcon color="currentColor" aria-hidden />
        </Clickable>}
    </Popout>;
}
