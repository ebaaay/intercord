import { getUserSettingLazy } from "@api/UserSettings";
import ErrorBoundary from "@components/ErrorBoundary";
import { MaskedLink, useLayoutEffect, useRef } from "@webpack/common";

import { useExpressionPicture, useOnScreen } from "./CustomEmoji";
import type { Pictures } from "./expressionPictures";
import { type LinkCard as Card, shortened } from "./linkCards";

// "Show embeds and preview website links pasted into chat". As for pictures, this
// Discord build either has the setting or not.
const showEmbeds = getUserSettingLazy<boolean>("textAndImages", "renderEmbeds")!;
function useEmbedsShown() {
    try {
        return showEmbeds.useSetting() !== false;
    } catch {
        return true;
    }
}

interface Place { channel: string; message: string; pictures?: Pictures; }

// From the community's host, and only once the card is close to the screen. Its room is
// kept, so that nothing moves when it comes.
function Picture({ picture, channel, message, pictures }: Place & { picture: NonNullable<Card["picture"]>; pictures: Pictures; }) {
    const place = useRef<HTMLDivElement>(null), name = { channel, message, hash: picture.hash };
    const shown = useExpressionPicture(pictures, name, useOnScreen(place));
    const scale = Math.min(1, 80 / Math.max(picture.width, picture.height));
    if (shown.state === "missing" || shown.state === "failed") return null;
    return <div className="ic-link-picture" ref={place} style={{ inlineSize: picture.width * scale, blockSize: picture.height * scale }}>
        {shown.state === "ready" && <img src={shown.src} alt="" draggable={false} onError={() => pictures.broken(name)} />}
    </div>;
}

function LinkCard({ card, ...place }: Place & { card: Card; }) {
    // Discord's own link, which asks before it opens a site that it does not know.
    return <div className="ic-link-card" role="group" aria-label="Link preview">
        <div className="ic-link-words">
        {card.site && <div className="ic-link-site"><bdi>{card.site}</bdi></div>}
        <MaskedLink className="ic-link-title" href={card.url}><bdi>{card.title ?? new URL(card.url).hostname}</bdi></MaskedLink>
        {card.description && <div className="ic-link-text"><bdi>{shortened(card.description)}</bdi></div>}
        </div>
        {card.picture && place.pictures && <Picture key={card.picture.hash} {...place} pictures={place.pictures} picture={card.picture} />}
    </div>;
}

export function LinkCards({ cards, limitTabs, ...place }: Place & { cards: Card[]; limitTabs?: () => void; }) {
    const shown = useEmbedsShown();
    // Cards that the setting brings back would each be a stop for Tab.
    useLayoutEffect(() => limitTabs?.(), [shown]);
    return shown ? <ErrorBoundary noop>{cards.map(card => <LinkCard key={card.url} card={card} {...place} />)}</ErrorBoundary> : null;
}
