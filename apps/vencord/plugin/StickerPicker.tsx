// The sticker button of our message box, beside the one for emoji. Discord's own
// picker knows only the stickers of Discord's servers.
import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { Clickable, Popout, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { KeyboardEvent } from "react";

import { discordText } from "./discordText";
import type { StickerView } from "./emojiList";
import type { Sticker } from "./expressions";
import { stickerLabel, StickerPicture } from "./Stickers";

const StickerIcon = findExportedComponentLazy("StickerIcon");
const COLUMNS = 4;

const folded = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

// By the name, the related emoji and the description. Names that begin with it come first.
export function findStickers(query: string, list: Sticker[] = []) {
    const wanted = folded(query.trim());
    if (!wanted) return list;
    const rank = ({ name, tags, description }: Sticker) => folded(name).startsWith(wanted) ? 0 : folded(name).includes(wanted) ? 1 : folded(tags + "\n" + (description ?? "")).includes(wanted) ? 2 : 3;
    return list.map(sticker => ({ sticker, rank: rank(sticker) })).filter(entry => entry.rank < 3).sort((a, b) => a.rank - b.rank).map(entry => entry.sticker);
}

export function StickerList({ name, view, choose }: { name: string; view: StickerView; choose: (sticker: Sticker) => void; }) {
    const [query, setQuery] = useState(""), [current, setCurrent] = useState(0);
    const field = useRef<HTMLInputElement>(null), grid = useRef<HTMLDivElement>(null);
    const found = findStickers(query, view.list);
    useLayoutEffect(() => { field.current?.focus(); }, []);
    function focus(at: number) {
        setCurrent(at);
        grid.current?.querySelectorAll<HTMLElement>("button")[at]?.focus();
    }
    // One Tab stop for all stickers, with the arrow keys inside.
    function move(event: KeyboardEvent) {
        const step = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS } as Record<string, number>)[event.key];
        const next = event.key === "Home" ? 0 : event.key === "End" ? found.length - 1 : step === undefined ? undefined : current + step;
        if (next === undefined) return;
        event.preventDefault();
        if (found[next]) focus(next);
        else if (event.key === "ArrowUp") field.current?.focus();
    }
    const empty = !view.list ? view.failed ? "Couldn’t load the stickers. Close this and try again in a moment." : "Loading stickers…"
        : view.list.length ? discordText("jyiGfc", "No stickers match your search") : "This server has no stickers yet.";
    return <>
        <input ref={field} type="search" className="ic-sticker-search" value={query} aria-label={discordText("hIbHm1", "Search for a sticker")}
            placeholder={discordText("dt5h1C", "Find the perfect sticker")} onChange={event => {
                setQuery(event.currentTarget.value);
                setCurrent(0);
            }} onKeyDown={event => {
                if (event.nativeEvent.isComposing || !found.length) return;
                if (event.key === "ArrowDown") {
                    event.preventDefault();
                    focus(0);
                } else if (event.key === "Enter" && !event.repeat && query.trim()) {
                    event.preventDefault();
                    choose(found[0]);
                }
            }} />
        <h3 id="ic-sticker-part"><bdi>{name}</bdi></h3>
        <div className="ic-sticker-grid" role="group" aria-labelledby="ic-sticker-part" ref={grid} onKeyDown={move}>
            {found.map((sticker, at) => <button key={sticker.id} type="button" aria-label={stickerLabel(sticker)} title={sticker.name} tabIndex={at === Math.min(current, found.length - 1) ? 0 : -1}
                onFocus={() => setCurrent(at)} onClick={() => choose(sticker)}>
                <StickerPicture sticker={sticker} view={view} size={80} />
            </button>)}
        </div>
        <p role="status">{found.length ? query.trim() && `${found.length} ${found.length === 1 ? "sticker" : "stickers"} found` : empty}</p>
    </>;
}

export function StickerButton({ className, disabled, name, view, choose, restoreFocus }: {
    className?: string; disabled?: boolean; name: string; view: StickerView; choose: (sticker: Sticker) => void; restoreFocus: () => void;
}) {
    const [open, setOpen] = useState(false);
    const button = useRef<HTMLDivElement>(null);
    function close() {
        setOpen(false);
        restoreFocus();
    }
    return <Popout targetElementRef={button} position="top" align="right" nudgeAlignIntoViewport animation={Popout.Animation.NONE} shouldShow={open && !disabled} onRequestClose={close}
        renderPopout={() => <div className="ic-sticker-picker" role="dialog" aria-label="Sticker Picker"
            // For React the picker is inside the message box, whose keys would send.
            onKeyDown={event => {
                event.stopPropagation();
                if (event.key !== "Escape") return;
                event.preventDefault();
                close();
            }}>
            <StickerList name={name} view={view} choose={sticker => {
                close();
                choose(sticker);
            }} />
        </div>}>
        {() => <Clickable innerRef={button} className={classes("ic-attach", "ic-emoji-button", className)} aria-label={discordText("z2s6/g", "Open Sticker Picker")} aria-haspopup="dialog"
            aria-expanded={open} aria-disabled={disabled} onClick={() => { if (!disabled) setOpen(shown => !shown); }}>
            <StickerIcon size="md" color="currentColor" />
        </Clickable>}
    </Popout>;
}
