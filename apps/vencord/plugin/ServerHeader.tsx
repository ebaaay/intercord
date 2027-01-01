import { findByPropsLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { MouseEvent, RefObject } from "react";

import { BANNER_SCROLL } from "./useBanner";
import { handleInviteKey } from "./headerKeys";

const GuildHeader = findComponentByCodeLazy("communityInfoVisible:", "animationOverlayHeight:", "disableBannerAnimation:");
const guilds = findByPropsLazy("dangerouslyConstructGuildRecordFromUntypedObject");
const spring = findByPropsLazy("Controller", "animated");
const Chevron = findExportedComponentLazy("ChevronSmallDownIcon");
const header = findCssClassesLazy("inviteButton", "guildDropdown", "guildBadgeAndName");

const withBanner = findCssClassesLazy("hasBanner", "bannerVisible", "headerContent");

// The list below says how far it is scrolled, because the banner goes up with it.
export interface HeaderBanner { src: string; broken: () => void; scrolled: RefObject<(top: number) => void>; }

interface Props {
    banner?: HeaderBanner;
    guildId: string;
    name: string;
    description?: string;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
}

export function ServerHeader({ banner, guildId, name, description, onMenu, onInvite }: Props) {
    const guild = useMemo(() => guilds.dangerouslyConstructGuildRecordFromUntypedObject({
        id: guildId, name, features: []
    }), [guildId, name]);
    const controller = useMemo(() => new spring.Controller({ value: 1, immediate: true }), []);
    useEffect(() => () => controller.dispose(), [controller]);

    // Once it has gone, the header is as it is without one.
    const [visible, setVisible] = useState(true);
    const frame = useRef<HTMLDivElement>(null), picture = useRef<HTMLImageElement>(null);
    const shown = !!banner, scrolled = banner?.scrolled;
    useLayoutEffect(() => {
        if (!scrolled) return;
        const move = (top: number) => {
            const left = Math.min(1, Math.max(0, 1 - top / BANNER_SCROLL)), up = (1 - left) * 90;
            controller.update({ value: left, immediate: true }).start();
            if (frame.current) Object.assign(frame.current.style, { opacity: String(left), transform: up ? `translateY(-${up}px)` : "" });
            if (picture.current) picture.current.style.transform = up ? `translateY(${up}px)` : "";
            setVisible(top < BANNER_SCROLL);
        };
        scrolled.current = move;
        return () => {
            scrolled.current = () => {};
            move(0);
        };
    }, [shown, scrolled, controller]);
    const over = shown && visible;

    // The built-in invite action always opens Discord. Intercept it on this header alone.
    const intercept = (target: EventTarget) => target instanceof Element && !!target.closest("." + header.inviteButton);
    return <div className="ic-guild-header" data-banner={shown || undefined} aria-label={description} title={description} onClickCapture={event => {
        if (intercept(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            onInvite();
        }
    }} onKeyDownCapture={event => handleInviteKey(event, () => intercept(event.target), onInvite)}>
        {banner && <div className="ic-banner" aria-hidden ref={frame}><img ref={picture} src={banner.src} alt="" draggable={false} onError={banner.broken} /></div>}
        <GuildHeader className={over ? withBanner.hasBanner : undefined} guild={guild} controller={controller} onClick={onMenu} onContextMenu={onMenu}
            renderBanner={false} bannerVisible={over} disableBannerAnimation aria-expanded={false}>
            <Chevron size="xs" color="currentColor" />
        </GuildHeader>
    </div>;
}
