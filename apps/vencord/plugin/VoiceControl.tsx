import { classes } from "@utils/misc";
import { Tooltip } from "@webpack/common";
import type { ReactNode } from "react";

/** A round button of a call with its name as a tooltip. With `refused` it says why it does nothing. */
export function Control({ label, pressed, danger, on, refused, onClick, children }: {
    label: string; pressed?: boolean; danger?: boolean; on?: boolean; refused?: string; onClick: () => void; children: ReactNode;
}) {
    return <Tooltip text={refused ?? label}>
        {props => <button {...props} type="button" className={classes("ic-voice-control", (pressed || danger) && "ic-voice-off", on && "ic-voice-on")}
            aria-label={label} aria-description={refused} aria-disabled={!!refused || undefined}
            onClick={() => { props.onClick?.(); if (!refused) onClick(); }}>{children}</button>}
    </Tooltip>;
}
