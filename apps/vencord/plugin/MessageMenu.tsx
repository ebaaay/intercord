import type { Patch } from "@utils/types";
import { ContextMenuApi, Menu, React } from "@webpack/common";
import type { MouseEvent, ReactElement, ReactNode } from "react";

import type { Member, Message } from "./chat";
import { EndPollIcon, endPollLabel } from "./EndPoll";
import { useModerationItems } from "./ModerationMenu";
import type { ViewIds } from "./viewIds";

import { PinIcon, type PinActions } from "./PinsPopout";
import { ReactionIcon } from "./Reactions";
import { createThread, ThreadIcon } from "./MessageThread";
import { type ReactionDetails, removeAllReactions, viewReactions } from "./ReactionsDialog";

interface Actions {
    pin?: { actions: PinActions; message: Message; };
    reactions?: { details: ReactionDetails; message: Message; };
    // Discord's own places for these two are inside its groups.
    viewReactions?: ReactNode;
    removeReactions?: ReactNode;
    endPoll?: () => void;
    // The message toolbar also offers the thread that is there already.
    startThread?: () => void;
    viewThread?: () => void;
    // Discord's own place for it is after Reply.
    thread?: ReactNode;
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
        const groups = [[react, "ic.viewReactions", ...items.slice(0, 2), "ic.thread"].filter(Boolean).join(","), items[2], "ic.removeReactions,ic.remove&&icDelete?.(ic)", items[3]];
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

const never = () => () => {};

// A hook, because Discord's menu accepts only its own items as children.
function useReactionItems(reactions: Actions["reactions"], restoreFocus?: () => void): Pick<Actions, "viewReactions" | "removeReactions"> {
    const id = reactions?.message.id ?? "";
    const offers = React.useSyncExternalStore(reactions?.details.subscribe ?? never, () => reactions?.details.offers(id));
    return {
        viewReactions: offers && <Menu.MenuItem id="ic-view-reactions" label={viewReactions()} icon={ReactionIcon}
            action={() => reactions?.details.open(id, false, restoreFocus)} />,
        removeReactions: offers === "manage" && <Menu.MenuItem id="ic-remove-reactions" label={removeAllReactions()} color="danger"
            action={() => reactions?.details.open(id, true, restoreFocus)} />
    };
}

interface MessageMenuProps { render: Renderer; actions: Actions; ids: ViewIds; author?: Member; restoreFocus?: () => void; }

function MessageMenu({ render, actions, ids, author, restoreFocus, extra }: MessageMenuProps & { extra?: ReactNode; }) {
    const moderation = useModerationItems(ids, author, { restoreFocus });
    const thread = actions.startThread && <Menu.MenuItem id="ic-thread" label={createThread()} icon={ThreadIcon} action={actions.startThread} />;
    const element = render({ ...actions, thread }, ContextMenuApi.closeContextMenu, deletion) as ReactElement<{ children?: ReactNode; }>;
    const poll = actions.endPoll && <Menu.MenuGroup><Menu.MenuItem id="end-poll-early" label={endPollLabel()} icon={EndPollIcon} action={actions.endPoll} /></Menu.MenuGroup>;
    return <section className="ic-message-menu" aria-label="Intercord message actions">
        {extra || poll || moderation ? React.cloneElement(element, {}, element.props.children, poll, extra, moderation) : element}
    </section>;
}

// Rights, pins and reactions can change while the menu is open.
function LiveMenu({ actions, ...props }: MessageMenuProps) {
    const { pin: pinning, reactions } = actions;
    const label = React.useSyncExternalStore(pinning?.actions.subscribe ?? never, () => pinning?.actions.state(pinning.message.id));
    const pin = pinning && label && <Menu.MenuGroup><Menu.MenuItem id="intercord-pin-message" label={label} icon={PinIcon}
        action={event => pinning.actions.choose(pinning.message, event, props.restoreFocus)} /></Menu.MenuGroup>;
    return <MessageMenu {...props} actions={{ ...actions, ...useReactionItems(reactions, props.restoreFocus) }} extra={pin} />;
}

export function openMessageMenu(event: MouseEvent, actions: Actions, ids: ViewIds, author?: Member, restoreFocus?: () => void) {
    event.preventDefault();
    event.stopPropagation();
    const render = menu;
    if (!render) return;
    const props = { render, ids, author, restoreFocus };
    ContextMenuApi.openContextMenu(event, () => actions.pin || actions.reactions
        ? <LiveMenu {...props} actions={actions} />
        : <MessageMenu {...props} actions={actions} />);
}
