import type { Patch } from "@utils/types";
import { ContextMenuApi, Menu, React } from "@webpack/common";
import type { MouseEvent, ReactElement, ReactNode } from "react";

import type { Member, Message } from "./chat";
import { EndPollIcon, endPollLabel } from "./EndPoll";
import { useModerationItems } from "./ModerationMenu";
import type { ViewIds } from "./viewIds";

import { PinIcon, type PinActions } from "./PinsPopout";

interface Actions {
    pin?: { actions: PinActions; message: Message; };
    endPoll?: () => void;
    edit?: () => void;
    reply?: () => void;
    react?: () => void;
    remove?: (event: MouseEvent) => void;
    copy: () => void;
    copyId: () => void;
}

type Renderer = (actions: Actions, close: () => void, remove?: Renderer) => ReactElement;
let menu: Renderer | undefined;
let deletion: Renderer | undefined;

export function bindMessageMenu(kind: "menu" | "delete", render: Renderer) {
    if (kind === "menu") menu = render;
    else deletion = render;
}

// Extract only the menu's presentation expressions. Running the enclosing hook
// would send MESSAGE_MENU_TIME_TO_CLOSE analytics even on dismissal.
function capture(source: string, kind: "menu" | "delete") {
    const item = (id: string, action: keyof Actions) => {
        const start = source.indexOf('{id:"' + id + '",label:');
        const prefix = source.slice(0, start).match(/\(0,\w+\.jsx\)\(\w+\.\w+,$/)?.[0];
        if (!prefix) return;
        const props = source.slice(start, source.indexOf("})", start) + 1);
        const label = props.match(/label:\w+\.intl\.string\(\w+\.t(?:\.\w+|\["[\w+/]+"\])\)/)?.[0];
        const icon = source.slice(start, start + 420).match(/leadingAccessory:\{type:"icon",icon:\w+\.\w+\}(?:,icon:\w+\.\w+)?/)?.[0];
        if (!label || !icon) return;
        return 'ic.' + action + '&&' + prefix + '{id:"' + id + '",' + label + ',' + icon +
            (action === "remove" ? ',color:"danger"' : '') + ',action:ic.' + action + '})';
    };
    let body: string | undefined;
    if (kind === "delete") body = item("delete", "remove");
    else {
        const shell = source.match(/\(0,\w+\.jsxs\)\(\w+\.\w+,\{"data-menu-migrated":!0,(?=.{0,150}?navId:)/)?.[0];
        const group = source.match(/\(0,\w+\.jsxs\)\(\w+\.\w+,\{children:\[\w+,\w+,\w+,\w+\]\}/)?.[0].split("[")[0];
        const label = source.match(/navId:"message",ariaLabel:(\w+\.intl\.string\(\w+\.t\.\w+\))/)?.[1];
        const items = [item("edit", "edit"), item("reply", "reply"), item("copy-text", "copy"), item("copy-message-id", "copyId")];
        if (!shell || !group || !label || items.some(i => !i)) return source;
        // A build without this item keeps the rest of the menu.
        const react = item("add-reaction", "react");
        const groups = [[react, ...items.slice(0, 2)].filter(Boolean).join(","), items[2], "ic.remove&&icDelete?.(ic)", items[3]];
        body = shell + 'navId:"intercord-message",onClose:icClose,"aria-label":' + label + ',children:[' +
            groups.map(children => group + '[' + children + ']})').join(",") + ']})';
    }
    if (!body) return source;
    return source.slice(0, -1) + ';$self.bindMessageMenu("' + kind + '",(ic,icClose,icDelete)=>' + body + ')}';
}

export const messageMenuPatches: Omit<Patch, "plugin">[] = [
    { find: ".MESSAGE_MENU_TIME_TO_CLOSE,{", replacement: { match: /^.+$/, replace: source => capture(source, "menu") } },
    // Many Discord menus have a "delete" item. Only the one for messages asks confirmDelete first.
    { find: /id:"delete",label:.{0,300}\.confirmDelete\(/, replacement: { match: /^.+$/, replace: source => capture(source, "delete") } }
];

interface MessageMenuProps { render: Renderer; actions: Actions; ids: ViewIds; author?: Member; restoreFocus?: () => void; }

function MessageMenu({ render, actions, ids, author, restoreFocus, pin }: MessageMenuProps & { pin?: ReactNode; }) {
    const moderation = useModerationItems(ids, author, { restoreFocus });
    const element = render(actions, ContextMenuApi.closeContextMenu, deletion) as ReactElement<{ children?: ReactNode; }>;
    const poll = actions.endPoll && <Menu.MenuGroup><Menu.MenuItem id="end-poll-early" label={endPollLabel()} icon={EndPollIcon} action={actions.endPoll} /></Menu.MenuGroup>;
    return <section className="ic-message-menu" aria-label="Intercord message actions">
        {pin || poll || moderation ? React.cloneElement(element, {}, element.props.children, poll, pin, moderation) : element}
    </section>;
}

function PinnableMenu({ actions, ...props }: MessageMenuProps & { actions: Actions & Required<Pick<Actions, "pin">>; }) {
    const { actions: pins, message } = actions.pin;
    const label = React.useSyncExternalStore(pins.subscribe, () => pins.state(message.id));
    const pin = label && <Menu.MenuGroup><Menu.MenuItem id="intercord-pin-message" label={label} icon={PinIcon}
        action={event => pins.choose(message, event, props.restoreFocus)} /></Menu.MenuGroup>;
    return <MessageMenu {...props} actions={actions} pin={pin} />;
}

export function openMessageMenu(event: MouseEvent, actions: Actions, ids: ViewIds, author?: Member, restoreFocus?: () => void) {
    event.preventDefault();
    event.stopPropagation();
    const render = menu;
    if (!render) return;
    const props = { render, ids, author, restoreFocus };
    const { pin } = actions;
    ContextMenuApi.openContextMenu(event, () => pin
        ? <PinnableMenu {...props} actions={{ ...actions, pin }} />
        : <MessageMenu {...props} actions={actions} />);
}
