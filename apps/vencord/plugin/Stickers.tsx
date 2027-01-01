// The stickers of a message, in the size that Discord gives them. Every sticker of
// a host is a still picture, so nothing here moves.
import { Tooltip, useRef } from "@webpack/common";

import { useExpressionPicture, useOnScreen } from "./CustomEmoji";
import { discordText } from "./discordText";
import type { StickerView } from "./emojiList";
import type { SentSticker } from "./expressions";
import type { Pictures } from "./expressionPictures";

// Discord's size in messages.
const SIZE = 160;

// As Discord reads it to a screen reader.
export function stickerLabel({ name, description }: { name: string; description?: string | null; }) {
    const stickerName = description ? `${name}, ${description}` : name;
    return discordText("rk6pOw", "Sticker, " + stickerName, { stickerName });
}

const Name = ({ name }: { name: string; }) => <span className="ic-sticker-name">:{name}:</span>;

function Drawn({ id, name, label, pictures, size }: { id: string; name: string; label: string; pictures: Pictures; size: number; }) {
    const place = useRef<HTMLSpanElement>(null), known = pictures.read({ sticker: id }).state === "ready";
    const shown = useExpressionPicture(pictures, { sticker: id }, useOnScreen(place, !known) || known);
    const lost = shown.state !== "ready" && shown.state !== "waiting";
    // The place keeps its size, so that a picture that comes late moves nothing.
    return <span ref={place} className="ic-sticker" style={{ width: size, height: size }} {...shown.state === "waiting" && { role: "img", "aria-label": label }}>
        {shown.state === "ready" ? <img src={shown.src} alt={label} draggable={false} onError={() => pictures.broken({ sticker: id })} /> : lost && <Name name={name} />}
    </span>;
}

// Only a sticker of this community's list is loaded. Any other one is its name.
export function StickerPicture({ sticker: { id, name }, view, size = SIZE }: { sticker: SentSticker; view: StickerView; size?: number; }) {
    const own = view.byId.get(id);
    if (own) return <Drawn id={id} name={own.name} label={stickerLabel(own)} pictures={view.pictures} size={size} />;
    return view.list || view.failed ? <Name name={name} />
        : <span className="ic-sticker" style={{ width: size, height: size }} role="img" aria-label={stickerLabel({ name })} />;
}

// `alone` if the message above has nothing else, so that its row has an empty line.
export function MessageStickers({ id, stickers, view, alone }: { id?: string; stickers: SentSticker[]; view: StickerView; alone?: boolean; }) {
    return <div id={id} className="ic-message-stickers" data-alone={alone || undefined}>
        {stickers.map(sticker => <Tooltip key={sticker.id} text={view.byId.get(sticker.id)?.name ?? sticker.name}>
            {({ onMouseEnter, onMouseLeave }) => <span {...{ onMouseEnter, onMouseLeave }}><StickerPicture sticker={sticker} view={view} /></span>}
        </Tooltip>)}
    </div>;
}
