import { findByPropsLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";
import { useEffect, useMemo } from "@webpack/common";
import type { MouseEvent } from "react";

import { handleInviteKey } from "./headerKeys";

const GuildHeader = findComponentByCodeLazy("communityInfoVisible:", "animationOverlayHeight:", "disableBannerAnimation:");
const guilds = findByPropsLazy("dangerouslyConstructGuildRecordFromUntypedObject");
const spring = findByPropsLazy("Controller", "animated");
const Chevron = findExportedComponentLazy("ChevronSmallDownIcon");
const header = findCssClassesLazy("inviteButton", "guildDropdown", "guildBadgeAndName");

interface Props {
    guildId: string;
    name: string;
    description?: string;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
    onManageChannels?: () => void;
}

export function ServerHeader({ guildId, name, description, onMenu, onInvite, onManageChannels }: Props) {
    const guild = useMemo(() => guilds.dangerouslyConstructGuildRecordFromUntypedObject({
        id: guildId, name, features: []
    }), [guildId, name]);
    const controller = useMemo(() => new spring.Controller({ value: 1, immediate: true }), []);
    useEffect(() => () => controller.dispose(), [controller]);

    // The built-in invite action always opens Discord. Intercept it on this header alone.
    const intercept = (target: EventTarget) => target instanceof Element && !!target.closest("." + header.inviteButton);
    return <div className="ic-guild-header" aria-label={description} title={description} onClickCapture={event => {
        if (intercept(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            onInvite();
        }
    }} onKeyDownCapture={event => handleInviteKey(event, () => intercept(event.target), onInvite)}>
        <GuildHeader guild={guild} controller={controller} onClick={onMenu} onContextMenu={onMenu}
            renderBanner={false} bannerVisible={false} disableBannerAnimation aria-expanded={false}>
            <Chevron size="xs" color="currentColor" />
        </GuildHeader>
        {onManageChannels && <button type="button" className="ic-channel-settings-trigger" onClick={onManageChannels}>
            Channel settings
        </button>}
    </div>;
}
