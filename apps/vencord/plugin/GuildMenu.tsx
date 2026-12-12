import ErrorBoundary from "@components/ErrorBoundary";
import { getIntlMessageFromHash as label } from "@utils/discord";
import { extractAndLoadChunksLazy, findByPropsLazy } from "@webpack";
import { ContextMenuApi, Menu, React, useMemo } from "@webpack/common";
import type { MouseEvent, ReactElement, ReactNode } from "react";

import type { Pin } from "./rail";
import type { useReadState } from "./readState";

const guilds = findByPropsLazy("dangerouslyConstructGuildRecordFromUntypedObject");
const loadGuildMenu = extractAndLoadChunksLazy(["guildHeaderDropdownButtonRef"],
    /handleHeaderContextMenu=.{0,240}?Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\)/);

type ReadState = ReturnType<typeof useReadState>;
interface Actions {
    pin: Pin;
    read?: ReadState;
    invite: () => void;
    edit: () => void;
    move: (position: number) => void;
    unpin: () => void;
}

type Item = ReactElement<{ id?: string; label?: ReactNode; children?: ReactNode; navId?: string; }>;
let guildMenu: (props: { guild: unknown; hideSettings: boolean; }) => Item;
export function bindGuildMenu(render: typeof guildMenu) {
    guildMenu = render;
}

function Management({ edit, move, unpin }: Actions) {
    return <>
        <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-settings" label={label("154/bL")} action={edit} />
            <Menu.MenuItem id="intercord-move" label={label("A95Fzm")}>
                <Menu.MenuItem id="intercord-first" label={label("IMqgs9")} action={() => move(0)} />
                <Menu.MenuItem id="intercord-last" label={label("8fQe3x")} action={() => move(9999)} />
            </Menu.MenuItem>
        </Menu.MenuGroup>
        <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-unpin" label={label("J2TBi3")} color="danger" action={unpin} />
        </Menu.MenuGroup>
    </>;
}

function LocalMenu(props: Actions) {
    return <Menu.Menu navId="intercord-pin" onClose={ContextMenuApi.closeContextMenu}>
        <Menu.MenuGroup>
            <Menu.MenuItem id="invite-people" label={label("Sd8Ixw")} action={props.invite} />
        </Menu.MenuGroup>
        {Management(props)}
    </Menu.Menu>;
}

function ExternalMenu(props: Actions) {
    const guild = useMemo(() => guilds.dangerouslyConstructGuildRecordFromUntypedObject({
        id: "0", name: props.pin.name, features: []
    }), [props.pin.name]);
    const menu = guildMenu({ guild, hideSettings: true });
    const read = props.read;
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
            case "hide-muted-channels":
                return read && <Menu.MenuCheckboxItem id={id} label={label("UwOLJO")} checked={read.hideMuted} action={read.toggleHide} />;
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
    return React.cloneElement(menu, { navId: "intercord-pin" }, groups, Management(props));
}

export function openGuildMenu(event: MouseEvent, props: Actions) {
    ContextMenuApi.openContextMenuLazy(event, async () => {
        const loaded = await loadGuildMenu().catch(() => false);
        const fallback = () => <LocalMenu {...props} />;
        if (!loaded || !guildMenu) return fallback;
        return () => <ErrorBoundary fallback={fallback}><ExternalMenu {...props} /></ErrorBoundary>;
    });
}
