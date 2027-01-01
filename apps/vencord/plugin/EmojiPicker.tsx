// The emoji button of our message box. Discord's own picker knows only Discord's
// servers, so the emoji of this community have their own part above it.
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { findByPropsLazy } from "@webpack";
import { Clickable, Popout, useRef, useState } from "@webpack/common";
import type { KeyboardEvent } from "react";

import { CustomEmoji } from "./CustomEmoji";
import { discordText } from "./discordText";
import { emojiLabels, type EmojiView, takeNames } from "./emojiList";
import { ReactionIcon, UnicodePicker } from "./Reactions";

const COLUMNS = 9;
const unicode = findByPropsLazy("convertNameToSurrogate");
takeNames(name => {
    try {
        return !!unicode.convertNameToSurrogate(name);
    } catch {
        return false;
    }
});
const openPicker = () => discordText("P7WKHp", "Open Emoji Picker");

// One Tab stop, with the arrow keys inside.
export function CommunityEmoji({ name, view, choose }: { name: string; view: EmojiView; choose: (label: string, keep: boolean) => void; }) {
    const entries = emojiLabels(view.list);
    const [current, setCurrent] = useState(0);
    const grid = useRef<HTMLDivElement>(null);
    if (!entries.length) return null;
    function move(event: KeyboardEvent) {
        const step = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS } as Record<string, number>)[event.key];
        const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 : step === undefined ? undefined : current + step;
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        if (!entries[next]) return;
        setCurrent(next);
        grid.current?.querySelectorAll<HTMLElement>("button")[next]?.focus();
    }
    return <div className="ic-emoji-part">
        <h3 id="ic-emoji-part"><bdi>{name}</bdi></h3>
        <div className="ic-emoji-grid" role="group" aria-labelledby="ic-emoji-part" ref={grid} onKeyDown={move}>
            {entries.map(({ emoji, label }, at) => <button key={emoji.id} type="button" aria-label={label} title={label} tabIndex={at === Math.min(current, entries.length - 1) ? 0 : -1}
                onFocus={() => setCurrent(at)} onClick={event => choose(label, event.shiftKey)}>
                <CustomEmoji id={emoji.id} name={emoji.name} view={view} />
            </button>)}
        </div>
    </div>;
}

export function EmojiButton({ className, disabled, name, view, insert, restoreFocus }: {
    className?: string; disabled?: boolean; name: string; view?: EmojiView;
    insert: (text: string) => void; restoreFocus: () => void;
}) {
    const [open, setOpen] = useState(false);
    const button = useRef<HTMLDivElement>(null);
    function close() {
        setOpen(false);
        restoreFocus();
    }
    // As in Discord, Shift keeps the picker open for the next one.
    function choose(text: string, keep: boolean) {
        insert(text);
        if (!keep) close();
    }
    return <Popout targetElementRef={button} position="top" align="right" nudgeAlignIntoViewport animation={Popout.Animation.NONE} shouldShow={open && !disabled} onRequestClose={close}
        renderPopout={() => <div className="ic-emoji-picker" role="dialog" aria-label="Emoji Picker"
            // For React the picker is inside the message box, whose keys would send.
            onKeyDown={event => {
                event.stopPropagation();
                if (event.key !== "Escape") return;
                event.preventDefault();
                close();
            }}>
            {view && <CommunityEmoji name={name} view={view} choose={choose} />}
            <ErrorBoundary noop><UnicodePicker choose={text => choose(text, true)} close={close} /></ErrorBoundary>
        </div>}>
        {() => <Clickable innerRef={button} className={classes("ic-attach", "ic-emoji-button", className)} aria-label={openPicker()} aria-haspopup="dialog"
            aria-expanded={open} aria-disabled={disabled} onClick={() => { if (!disabled) setOpen(shown => !shown); }}>
            <ReactionIcon size="md" color="currentColor" />
        </Clickable>}
    </Popout>;
}
