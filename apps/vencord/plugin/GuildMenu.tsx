import ErrorBoundary from "@components/ErrorBoundary";
import { getIntlMessageFromHash as label } from "@utils/discord";
import { extractAndLoadChunks, findByPropsLazy } from "@webpack";
import { ContextMenuApi, Menu, React, useMemo } from "@webpack/common";
import type { MouseEvent, ReactElement, ReactNode } from "react";

import { discordText, leaveServer } from "./discordText";
import { menuLoader } from "./menuLoader";
import type { Pin } from "./rail";
import type { useReadState } from "./readState";

const guilds = findByPropsLazy("dangerouslyConstructGuildRecordFromUntypedObject");

type ReadState = ReturnType<typeof useReadState>;
interface Actions {
    pin: Pin;
    read?: ReadState;
    invite: () => void;
    // Only for a member who may change the community's settings.
    settings?: () => void;
    // Set while a member is signed in to a host with invites.
    invites?: () => void;
    edit: () => void;
    add: () => void;
    move: (position: number) => void;
    unpin: () => void;
    // Only for a signed-in member who may leave. The owner has to transfer first.
    leave?: () => void;
}

type Item = ReactElement<{ id?: string; label?: ReactNode; children?: ReactNode; "aria-label"?: string; }>;
let guildMenu: (props: { guild: unknown; hideSettings: boolean; }) => Item;
export function bindGuildMenu(render: typeof guildMenu) {
    guildMenu = render;
}

const loadGuildMenu = menuLoader(() => !!guildMenu, () => extractAndLoadChunks(["guildHeaderDropdownButtonRef"],
    /handleHeaderContextMenu=.{0,240}?Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\)/));

function Management({ settings, edit, add, move, unpin, invites, leave }: Actions) {
    return <>
        <Menu.MenuGroup>
            {settings && <Menu.MenuItem id="intercord-settings" label={label("154/bL")} action={settings} />}
            {invites && <Menu.MenuItem id="intercord-invites" label={discordText("ngRFjZ", "Invites")} action={invites} />}
            <Menu.MenuItem id="intercord-edit" label="Edit sidebar shortcut" action={edit} />
            <Menu.MenuItem id="intercord-move" label={label("A95Fzm")}>
                <Menu.MenuItem id="intercord-first" label={label("IMqgs9")} action={() => move(0)} />
                <Menu.MenuItem id="intercord-last" label={label("8fQe3x")} action={() => move(9999)} />
            </Menu.MenuItem>
        </Menu.MenuGroup>
        <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-add" label="Add another Intercord server" action={add} />
            <Menu.MenuItem id="intercord-unpin" label="Remove from sidebar" color="danger" action={unpin} />
        </Menu.MenuGroup>
        {leave && <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-leave" label={leaveServer()} color="danger" action={leave} />
        </Menu.MenuGroup>}
    </>;
}

function muteToggle(read?: ReadState) {
    return read && <Menu.MenuCheckboxItem id="hide-muted-channels" label={label("UwOLJO")} checked={read.hideMuted} action={read.toggleHide} />;
}

function LocalMenu(props: Actions) {
    return <Menu.Menu navId="intercord-pin" onClose={ContextMenuApi.closeContextMenu}>
        <Menu.MenuGroup>
            <Menu.MenuItem id="invite-people" label={label("Sd8Ixw")} action={props.invite} />
            {muteToggle(props.read)}
        </Menu.MenuGroup>
        {Management(props)}
    </Menu.Menu>;
}

function ExternalMenu(props: Actions) {
    const guild = useMemo(() => guilds.dangerouslyConstructGuildRecordFromUntypedObject({
        id: "0", name: "intercord", features: []
    }), []);
    const menu = guildMenu({ guild, hideSettings: true });
    const read = props.read;
    // Keep a way to reveal hidden channels even if the native menu omits the item.
    let toggle = muteToggle(read);
    // The actual guild menu supplies group order, localized labels and presentation.
    // Never forward its callbacks, nested menus, permission checks or guild actions.
    function item(child: ReactNode): ReactNode {
        if (!React.isValidElement<Item["props"]>(child)) return null;
        const { id, label: text } = child.props;
        switch (id) {
            case "mark-guild-read":
                return <Menu.MenuItem id={id} label={text} disabled={!read?.unread.size} action={read?.markAll} />;
            case "invite-people":
                return <Menu.MenuItem id={id} label={label("Sd8Ixw")} action={props.invite} />;
            case "hide-muted-channels": {
                const control = toggle;
                toggle = undefined;
                return control;
            }
            default:
                return null;
        }
    }
    const groups = React.Children.map(menu.props.children, group => {
        if (!React.isValidElement<Item["props"]>(group)) return null;
        const children = React.Children.map(group.props.children, item);
        return children?.length ? <Menu.MenuGroup>{children}</Menu.MenuGroup> : null;
    });
    if (!groups?.length) return <LocalMenu {...props} />;
    // Cloning the shell would retain Discord's onSelect and other callbacks.
    return <Menu.Menu navId="intercord-pin" aria-label={menu.props["aria-label"]} onClose={ContextMenuApi.closeContextMenu}>
        {groups}
        {toggle && <Menu.MenuGroup>{toggle}</Menu.MenuGroup>}
        {Management(props)}
    </Menu.Menu>;
}

export function openGuildMenu(event: MouseEvent, props: Actions) {
    event.preventDefault();
    event.stopPropagation();
    ContextMenuApi.openContextMenuLazy(event, async () => {
        const fallback = () => <LocalMenu {...props} />;
        if (!await loadGuildMenu()) return fallback;
        return () => <ErrorBoundary fallback={fallback}><ExternalMenu {...props} /></ErrorBoundary>;
    });
}
