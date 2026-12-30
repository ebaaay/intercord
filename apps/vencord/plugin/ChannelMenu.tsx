import ErrorBoundary from "@components/ErrorBoundary";
import { copyWithToast, getIntlMessageFromHash as label } from "@utils/discord";
import type { Patch } from "@utils/types";
import { extractAndLoadChunks, findByCodeLazy } from "@webpack";
import { ContextMenuApi, Menu, useMemo } from "@webpack/common";
import type { ComponentProps, MouseEvent, ReactElement, ReactNode } from "react";

import { type ManageChannels, manageChannelItems } from "./ChannelAdminMenu";
import type { Channel } from "./chat";
import { menuLoader } from "./menuLoader";
import type { Reads } from "./memberReads";

type Group = "mark-as-read-or-favorite" | "channel-actions" | "notifications" | "developer-actions";
type Renderer = (groups: Record<Group, ReactNode>) => ReactElement;
let renderMenu: Renderer | undefined;
export function bindChannelMenu(render: Renderer) {
    renderMenu = render;
}

// The text channel row's own loader. Discord moves that row between modules, so it names its module itself.
const rowLoader = /Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\);return .{0,80}?\}\)\};renderChannelInfo\(/;
const loadChannelMenu = menuLoader(() => !!renderMenu, () => extractAndLoadChunks(["renderChannelInfo(", rowLoader], rowLoader));

// Capture the channel list menu's JSX separately from its activity, experiment
// and permission hooks. Keep the original renderer intact for Discord channels.
// Vencord spends a patch on the first matching module that runs. Voice, thread, report and overlay
// menus share the group keys, so name the text channel menu, which is the one loadChannelMenu loads.
export const channelMenuPatch: Omit<Patch, "plugin"> = {
    find: '"ChannelListTextChannelContextMenu"',
    replacement: {
        match: /;return(\(0,\i\.jsxs\)\(\i\.\i,\{"data-menu-migrated":!0,.{0,160}?navId:"channel-context",onClose:\i\.\i,"aria-label":\i\.intl\.string\(\i\.t\.\i\),)onSelect:\i,children:\[(.{1,1400}?"developer-actions"\))\]\}\)\}/,
        replace(original, shell, children) {
            const groups = Array.from(children.matchAll(/(\(0,[\w$]+\.jsxs?\)\([\w$]+\.[\w$]+,\{children:)[^}]+\},"(mark-as-read-or-favorite|channel-actions|notifications|developer-actions)"\)/g),
                ([, start, key]) => `${start}ic["${key}"]},"${key}")`);
            if (groups.length !== 4) return original;
            const menu = shell.replace('"channel-context"', '"intercord-channel"');
            return `${original}$self.bindChannelMenu(function(ic){return ${menu}children:[${groups.join(",")}]})});`;
        }
    }
};

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");
const usePinItem = findByCodeLazy('id:"pin-channel"', ".isFavorite(");
const useMuteItem = findByCodeLazy('id:"mute-channel"', ".isChannelMuted(");
const useInviteItem = findByCodeLazy('id:"invite-people"', ".GroupPlusIcon");
const useCopyLinkItem = findByCodeLazy('id:"channel-copy-link"');
const useCopyIdItem = findByCodeLazy("devmode-copy-id-", "showWithoutDeveloperMode");

interface Props {
    address: string;
    channel: Channel;
    read: Reads;
    unread: boolean;
    onInvite: () => void;
    manage?: ManageChannels;
}

// Only carry presentation across the boundary. In particular, discard the
// Discord duration submenu and every native callback, including nested actions.
type ItemElement = ReactElement<ComponentProps<typeof Menu.MenuItem>, typeof Menu.MenuItem>;
function localItem(item: ItemElement | null | undefined, action: () => void, text?: string) {
    if (!item) return null;
    const { id, label, color, icon, leadingAccessory } = item.props;
    return <Menu.MenuItem key={id} id={id} label={text ?? label} color={color} icon={icon} leadingAccessory={leadingAccessory} action={action} />;
}

function ChannelMenu({ channel, address, read, unread, onInvite, manage }: Props) {
    // The local channel and operator IDs must never enter Discord's stores.
    const record = useMemo(() => makeChannel({ id: "0", guild_id: "0", type: 0, name: "intercord" }), []);
    const invite = useInviteItem({});
    const pin = usePinItem(record);
    const link = useCopyLinkItem(record);
    const mute = useMuteItem(record);
    const copyId = useCopyIdItem({ id: record.id, label: label("gFHI3k") });
    const { id, latestMessageId } = channel;
    const { markUnread } = read;
    const markRead = <Menu.MenuItem key="read" id="mark-channel-read" label={label("e6RscS")} disabled={!unread}
        action={() => latestMessageId && read.markRead(id, latestMessageId)} />;
    return renderMenu!({
        "mark-as-read-or-favorite": markUnread ? [markRead,
            <Menu.MenuItem key="unread" id="mark-channel-unread" label={label("RpE9k7")}
                disabled={unread || !latestMessageId} action={() => markUnread(id)} />
        ] : markRead,
        "channel-actions": [
            localItem(invite, onInvite),
            localItem(pin, () => read.togglePin(id), read.pinned.has(id) ? label("M5PWSf") : undefined),
            localItem(link, () => copyWithToast(address), "Copy community address")
        ],
        notifications: localItem(mute, () => read.toggleMute(id), read.muted.has(id) ? label("OYefme") : undefined),
        "developer-actions": [
            ...manage ? manageChannelItems(manage, id, channel.categoryId) : [],
            copyId && localItem(copyId, () => copyWithToast(id))
        ]
    });
}

export function openChannelMenu(event: MouseEvent, props: Props) {
    event.preventDefault();
    event.stopPropagation();
    ContextMenuApi.openContextMenuLazy(event, async () => {
        const fallback = () => <Menu.Menu navId="intercord-channel" onClose={ContextMenuApi.closeContextMenu}>
            <Menu.MenuItem id="unavailable" label="Channel menu unavailable in this Discord build" disabled />
            {props.manage && manageChannelItems(props.manage, props.channel.id, props.channel.categoryId)}
        </Menu.Menu>;
        const loaded = await loadChannelMenu();
        return () => <section aria-label="Intercord channel actions">
            {loaded ? <ErrorBoundary fallback={fallback}><ChannelMenu {...props} /></ErrorBoundary> : fallback()}
        </section>;
    });
}
