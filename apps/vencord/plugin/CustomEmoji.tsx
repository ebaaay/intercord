import { classes } from "@utils/misc";
import { React, Tooltip, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { RefObject } from "react";

import type { EmojiView } from "./emojiList";
import { type PictureName, pictureKey } from "./expressions";
import type { Pictures } from "./expressionPictures";

// Whether the element has been on the screen, or close to it, since it is there.
export function useOnScreen(element: RefObject<Element | null>, needed = true) {
    const [seen, setSeen] = useState(false);
    useLayoutEffect(() => {
        if (seen || !needed || !element.current) return;
        const watcher = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setSeen(true); }, { rootMargin: "200px 0px" });
        watcher.observe(element.current);
        return () => watcher.disconnect();
    }, [seen, needed]);
    return seen;
}

export function useExpressionPicture(pictures: Pictures, name: PictureName, onScreen = true) {
    const key = pictureKey(name);
    const [subscribe, read] = useMemo(() => [(changed: () => void) => pictures.use(name, changed, onScreen), () => pictures.read(name)] as const, [pictures, key, onScreen]);
    return React.useSyncExternalStore(subscribe, read);
}

// Its picture, or its name while there is none. Discord's styles for its own
// emoji give the size.
function Drawn({ id, name, jumbo, pictures, className }: { id: string; name: string; jumbo?: boolean; pictures: Pictures; className?: string; }) {
    const place = useRef<HTMLSpanElement>(null), known = pictures.read({ emoji: id }).state === "ready";
    const shown = useExpressionPicture(pictures, { emoji: id }, useOnScreen(place, !known) || known);
    const text = `:${name}:`, style = classes("emoji", "ic-emoji", jumbo && "jumboable", className);
    // One element for both, because the watcher of the screen stays with it.
    if (shown.state !== "ready") return <span ref={place} {...shown.state === "waiting" && { className: style, role: "img", "aria-label": text }}>{shown.state === "waiting" ? null : text}</span>;
    return <Tooltip text={text}>{({ onMouseEnter, onMouseLeave }) =>
        <img className={style} src={shown.src} alt={text} draggable={false} {...{ onMouseEnter, onMouseLeave }} onError={() => pictures.broken({ emoji: id })} />
    }</Tooltip>;
}

// Only an emoji of this community's list is loaded. Everything else is its name.
export function CustomEmoji({ id, name, view, ...more }: { id: string; name: string; view: EmojiView; jumbo?: boolean; className?: string; }) {
    const emoji = view.byId.get(id);
    return emoji ? <Drawn {...more} id={id} name={emoji.name} pictures={view.pictures} /> : <>:{name}:</>;
}

// A text without formatting, as forum posts have it.
export function EmojiText({ text, view }: { text: string; view?: EmojiView; }) {
    if (!view) return <>{text}</>;
    const parts = text.split(/<a?:(\w{2,32}):(\d+)>/);
    return <>{parts.map((part, at) => at % 3 === 0 ? part : at % 3 === 1 ? <CustomEmoji key={at} id={parts[at + 1]} name={part} view={view} /> : null)}</>;
}
