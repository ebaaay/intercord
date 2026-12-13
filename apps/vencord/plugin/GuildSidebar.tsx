import { React } from "@webpack/common";
import type { HTMLAttributes, MouseEvent, ReactElement, ReactNode } from "react";

export const sidebarPatch = {
    find: "favorite-guild-header-context",
    replacement: {
        match: /class \i extends \i\.PureComponent\{(?=historyUnlisten=\(\)=>\{\};guildHeaderRef=)/,
        replace: "$&static{$self.bindSidebar(this.prototype.render)}"
    }
};

type Render = () => ReactElement<HTMLAttributes<HTMLElement>>;
let render: Render | undefined;

export function bindSidebar(method: Render) {
    render = method;
}

interface Props {
    guildId: string;
    name: string;
    header: ReactNode;
    list: ReactNode;
    onMenu: (event: MouseEvent) => void;
    onKeyDown?: HTMLAttributes<HTMLElement>["onKeyDown"];
}

export function GuildSidebar({ guildId, name, header, list, onMenu, onKeyDown }: Props) {
    if (!render) throw new Error("Discord guild sidebar renderer unavailable");
    const nav = render.call({
        props: { guild: { id: guildId, name } },
        state: { hasGuildSubheader: false },
        handleContextMenu: (event: MouseEvent) => {
            if (!event.defaultPrevented) onMenu(event);
        },
        renderGuildHeader: () => header,
        renderChannelList: () => list
    });
    // The middle child is a connected guild subheader. Never mount it for an
    // external guild, even when Discord would hide it after reading its stores.
    const { children } = nav.props;
    if (nav.type !== "nav" || !Array.isArray(children) || children.length !== 3 || children[0] !== header || children[2] !== list)
        throw new Error("Discord guild sidebar structure changed");
    return React.cloneElement(nav, { onKeyDown }, children[0], children[2]);
}
