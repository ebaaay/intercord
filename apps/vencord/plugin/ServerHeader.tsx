import { findByPropsLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";
import { useEffect, useMemo } from "@webpack/common";
import type { MouseEvent } from "react";

const GuildHeader = findComponentByCodeLazy("communityInfoVisible:", "animationOverlayHeight:", "disableBannerAnimation:");
const guilds = findByPropsLazy("dangerouslyConstructGuildRecordFromUntypedObject");
const spring = findByPropsLazy("Controller", "animated");
const Chevron = findExportedComponentLazy("ChevronSmallDownIcon");
const header = findCssClassesLazy("inviteButton", "guildDropdown", "guildBadgeAndName");

interface Props {
    guildId: string;
    name: string;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
}

export function ServerHeader({ guildId, name, onMenu, onInvite }: Props) {
    const guild = useMemo(() => guilds.dangerouslyConstructGuildRecordFromUntypedObject({
        id: guildId, name, features: []
    }), [guildId, name]);
    const controller = useMemo(() => new spring.Controller({ value: 1, immediate: true }), []);
    useEffect(() => () => controller.dispose(), [controller]);

    // The built-in invite action always opens Discord. Intercept it on this header alone.
    const intercept = (target: EventTarget) => target instanceof Element && !!target.closest("." + header.inviteButton);
    return <div className="ic-guild-header" onClickCapture={event => {
        if (intercept(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            onInvite();
        }
    }} onKeyDownCapture={event => {
        if ((event.key === "Enter" || event.key === " ") && intercept(event.target)) {
            event.stopPropagation();
            event.preventDefault();
            onInvite();
        }
    }}>
        <GuildHeader guild={guild} controller={controller} onClick={onMenu} onContextMenu={onMenu}
            renderBanner={false} bannerVisible={false} disableBannerAnimation aria-expanded={false}>
            <Chevron size="xs" color="currentColor" />
        </GuildHeader>
    </div>;
}
