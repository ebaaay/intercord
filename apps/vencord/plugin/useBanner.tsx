// The picture of the community's banner, for the top of the channel list and the settings.
import { useRef } from "@webpack/common";

import { useExpressionPicture } from "./CustomEmoji";
import type { Pictures } from "./expressionPictures";
import { noPictures } from "./RoleIcon";

// What Discord gives it, and how far the list scrolls until it has gone.
export const BANNER_HEIGHT = 130;
export const BANNER_SCROLL = 88;

// The old one stays until the new one is here. Nothing stays of another community or after a removal.
export function useBanner(pictures: Pictures | undefined, hash: string | null | undefined) {
    const shown = useExpressionPicture(pictures && hash ? pictures : noPictures, { banner: hash ?? "" }, !!pictures && !!hash);
    const last = useRef<{ pictures: Pictures; hash: string; src: string; }>(undefined);
    if (!pictures || !hash || last.current?.pictures !== pictures) last.current = undefined;
    if (pictures && hash && shown.state === "ready") last.current = { pictures, hash, src: shown.src };
    else if (shown.state !== "waiting") last.current = undefined;
    return last.current;
}
