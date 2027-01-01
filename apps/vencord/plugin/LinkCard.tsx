import { getUserSettingLazy } from "@api/UserSettings";
import ErrorBoundary from "@components/ErrorBoundary";
import { MaskedLink, useLayoutEffect } from "@webpack/common";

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

function LinkCard({ card }: { card: Card; }) {
    // Discord's own link, which asks before it opens a site that it does not know.
    return <div className="ic-link-card" role="group" aria-label="Link preview">
        {card.site && <div className="ic-link-site"><bdi>{card.site}</bdi></div>}
        <MaskedLink className="ic-link-title" href={card.url}><bdi>{card.title ?? new URL(card.url).hostname}</bdi></MaskedLink>
        {card.description && <div className="ic-link-text"><bdi>{shortened(card.description)}</bdi></div>}
    </div>;
}

export function LinkCards({ cards, limitTabs }: { cards: Card[]; limitTabs?: () => void; }) {
    const shown = useEmbedsShown();
    // Cards that the setting brings back would each be a stop for Tab.
    useLayoutEffect(() => limitTabs?.(), [shown]);
    return shown ? <ErrorBoundary noop>{cards.map(card => <LinkCard key={card.url} card={card} />)}</ErrorBoundary> : null;
}
