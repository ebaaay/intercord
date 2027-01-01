// SPDX-License-Identifier: GPL-3.0-or-later
import "./style.css";

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Flex } from "@components/Flex";
import { Paragraph } from "@components/Paragraph";
import { SettingsTab } from "@components/settings/tabs/BaseTab";
import { CogWheel } from "@components/Icons";
import SettingsPlugin from "@plugins/_core/settings";
import definePlugin, { OptionType } from "@utils/types";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, React, SelectedChannelStore, SelectedGuildStore, TextInput, Tooltip, useCallback, useLayoutEffect, UserStore, useState, useStateFromStores } from "@webpack/common";
import type { ReactNode } from "react";

import { api, configured } from "./api";
import { rememberInvite, splitInvite } from "./inviteCodes";
import { inviteChoicePatch, inviteListboxPatch, openCreateInvite, openInviteManager } from "./Invites";
import { forgetCommunity, keepOnlyAccount } from "./memberLifetime";
import { canonicalAddress } from "./protocol";
import { useRailItem } from "./listNavigator";
import { groupMap, interleave, MAX_SHORTCUT, type Pin, renamePins } from "./rail";
import { copyWithToast, getIntlMessageFromHash } from "@utils/discord";
import type { MouseEvent } from "react";
import { captureCategory } from "./Category";
import { bindMessageMenu, messageMenuPatches } from "./MessageMenu";
import { bindNativeMessage, nativeMessagePatches } from "./nativeMessage";
import { bindReplyBar, replyBarPatch } from "./replyBar";
import { bindChannelMenu, channelMenuPatch } from "./ChannelMenu";
import { bindMemberList, groupIcon, groupIconPatch, memberListPatch } from "./MemberList";
import { bindSidebar, sidebarPatch } from "./GuildSidebar";
import { bindChannelView, channelExperimentPatch } from "./ChannelView";
import { bindGuildMenu, openGuildMenu } from "./GuildMenu";
import { returnToRow } from "./rowFocus";
import type { Reads } from "./memberReads";
import { subscribePlaces, wantedPlace } from "./openPlace";
import { hasUnreadBadge, mentionBadge, mentionCount, mentionLabel, subscribeUnreadBadges } from "./unreadBadge";
import { CommunityIcon, forgetIcon } from "./CommunityIcon";
import { Accounts } from "./Accounts";
import { mayLeave, settingsFor } from "./SettingsScreen";
import { bindList, channelCurrentPatch } from "./GuildChannels";
import { VoicePanel, voicePanelPatch } from "./VoicePanel";
import { onReturnToCall } from "./voiceReturn";
import { DiscordSlot, memberVisits, Workspace } from "./Workspace";
import { accountBookmarks, bookmarkFromAddress, markCommunityLeft, setAccountBookmarks, upsertCommunity, type AccountBookmarks } from "./accountDirectory";

const settings = definePluginSettings({
    pins: { type: OptionType.CUSTOM, default: [] as Pin[] },
    joinedCommunities: { type: OptionType.CUSTOM, default: {} as AccountBookmarks },
    manage: { type: OptionType.COMPONENT, component: ManagePins }
});

function ManagePins() {
    const { pins } = settings.use(["pins"]);
    return (
        <Flex flexDirection="column" gap={8}>
            <Accounts />
            <Paragraph>Open a server from your sidebar to browse its channels. Right-click to edit or remove it. Opening a server contacts its host.</Paragraph>
            {pins.map(pin => (
                <Button key={pin.address} variant="secondary" onClick={() => edit(pin)}>
                    <CommunityIcon address={pin.address} name={pin.name} /> {pin.name} · {pin.address}
                </Button>
            ))}
            <Button onClick={() => edit()}>Add a server</Button>
        </Flex>
    );
}

// Intercord's own page in Discord's user settings.
const settingsKey = "intercord";
function SettingsPage() {
    return <SettingsTab><ManagePins /></SettingsTab>;
}

function edit(pin?: Pin) {
    openModal(props => <Editor modal={props} pin={pin} />);
}

type Preview = Awaited<ReturnType<typeof api.discover>>;

function Lookup({ address, onLookup }: { address: string; onLookup?: (request: Promise<Preview>) => void; }) {
    const [result, setResult] = useState<Preview | "pending" | "failed" | null>(null);
    if (!configured) return <Paragraph>Configure a trusted web host or use the desktop plugin.</Paragraph>;

    const lookup = async () => {
        setResult("pending");
        try {
            const request = api.discover(address);
            onLookup?.(request);
            setResult(await request);
        } catch {
            setResult("failed");
        }
    };

    return (
        <Flex flexDirection="column" gap={8}>
            <Button variant="secondary" onClick={lookup} disabled={!address || result === "pending"}>
                {result === "pending" ? "Looking up…" : "Look up server"}
            </Button>
            <div role="status" className="ic-preview">
                {result === "failed" && <Paragraph>Could not verify this server. Check the address or try again later. You can still add it to your sidebar.</Paragraph>}
                {result && typeof result === "object" && <>
                    <Paragraph weight="medium"><bdi>{result.name}</bdi></Paragraph>
                    <Paragraph>Domain <bdi>{result.domain}</bdi></Paragraph>
                    <Paragraph>Operator <bdi>{result.origin}</bdi></Paragraph>
                    {result.membership && <Paragraph>Membership required to open this community.</Paragraph>}
                </>}
            </div>
        </Flex>
    );
}

function Editor({ modal, pin }: { modal: RenderModalProps; pin?: Pin; }) {
    const [name, setName] = useState(pin?.name ?? "");
    const [input, setInput] = useState(pin?.address ?? "");
    const [position, setPosition] = useState(String(pin?.after ?? 1));
    const [, refreshValidation] = useState(0);
    const [lookup, setLookup] = useState<{ address: string; request: Promise<Preview>; aliases?: string[]; }>();
    const pasted = splitInvite(input);
    const address = canonicalAddress(pasted.address);
    const aliases = lookup?.address === address ? lookup.aliases : undefined;
    const matches = (p: Pin) => p.address !== pin?.address && (p.address === address || aliases?.includes(p.address));
    const duplicate = settings.store.pins.some(matches);
    const error = pasted.code === null ? "The invite is incomplete. Copy all of it again."
        : duplicate ? "This server is already in your sidebar." + (pasted.code ? " Open it and paste the invite there." : "")
        : pasted.address.trim() && !address ? "Use a domain with an optional lowercase community slug, like community.example/my-community."
        : !/^\d{1,4}$/.test(position) ? "Choose a whole number from 0 to 9999."
        : name.trim().length > MAX_SHORTCUT ? `Use at most ${MAX_SHORTCUT} characters.`
        : undefined;

    function save() {
        const next = { name: name.trim(), address, after: Number(position) };
        // Vencord wraps stored entries in proxies that Electron cannot clone over IPC.
        const pins = settings.plain.pins ?? [];
        if (pins.some(matches)) {
            refreshValidation(revision => revision + 1);
            return;
        }
        if (pasted.code) rememberInvite(address, pasted.code);
        settings.store.pins = pin ? pins.map(p => p.address === pin.address ? next : p) : [...pins, next];
        if (pin && pin.address !== address) {
            void forgetIcon(pin.address);
            forgetCommunity(pin.address);
        }
        modal.onClose();
    }

    function onLookup(request: Promise<Preview>) {
        setLookup({ address, request });
        void request.then(({ aliases }) => setLookup(current =>
            current?.request === request ? { ...current, aliases } : current), () => {});
    }

    return (
        <Modal {...modal} title={pin ? "Edit server" : "Add a server"}
            subtitle="Looking up a server contacts its operator. Adding it to your sidebar saves its address. Joining as a member is a separate step."
            notice={error ? { message: error, type: "critical" } : undefined}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: modal.onClose },
                { text: pin ? "Save" : "Add to sidebar", variant: "primary", onClick: save, disabled: !address || !name.trim() || !!error }
            ]}>
            <Flex flexDirection="column" gap={12}>
                <section>
                    <Paragraph weight="medium">Server name</Paragraph>
                    <TextInput aria-label="Server name" value={name} onChange={setName} placeholder="My community" />
                </section>
                <section>
                    <Paragraph weight="medium">Address or invite</Paragraph>
                    <TextInput aria-label="Address" value={input} onChange={value => {
                        setLookup(undefined);
                        setInput(value);
                    }} placeholder="community.example" />
                    <div role="status">
                        {address && (pasted.code || address.includes("xn--")) && <Paragraph>{pasted.code ? "Invite for " : "Address: "}<bdi>{address}</bdi></Paragraph>}
                        {address.includes("xn--") && <Paragraph>This name has letters that can look like others. Check that you trust where it came from.</Paragraph>}
                        {pasted.code && <Paragraph>The invite is used when you join, and is not saved.</Paragraph>}
                    </div>
                </section>
                <Lookup key={address} address={address} onLookup={onLookup} />
                <section>
                    <Paragraph weight="medium">Discord servers or folders above this server</Paragraph>
                    <TextInput aria-label="Discord entries above this server" value={position} onChange={setPosition} />
                    <Paragraph>Use 0 for the top. Each folder counts once.</Paragraph>
                </section>
                {pin && <Button variant="dangerSecondary" onClick={() => {
                    unpin(pin);
                    modal.onClose();
                }}>Remove from sidebar</Button>}
            </Flex>
        </Modal>
    );
}

function unpin(pin: Pin) {
    settings.store.pins = settings.plain.pins.filter(p => p.address !== pin.address);
    void forgetIcon(pin.address);
    forgetCommunity(pin.address);
}

function invite(pin: Pin) {
    const actions = memberVisits.get(pin.address)?.invites;
    if (actions) return openCreateInvite(pin, actions);
    openModal(props => <Modal {...props} title={getIntlMessageFromHash("Sd8Ixw")} subtitle={<><CommunityIcon address={pin.address} name={pin.name} /> {pin.name}</>}
        actions={[{ text: "Copy address", onClick: () => {
            copyWithToast(pin.address);
            props.onClose();
        }, variant: "primary" }]}>
        <Paragraph>Share this address with someone using Intercord. It grants no membership or posting access.</Paragraph>
        <Paragraph weight="medium">{pin.address}</Paragraph>
    </Modal>);
}

const reads = new Map<string, Reads>();

function serverMenu(event: MouseEvent, pin: Pin) {
    const visit = memberVisits.get(pin.address);
    const actions = visit?.invites;
    // The menu takes the focus, and is gone when a dialog from it closes.
    const before = document.activeElement as HTMLElement | null;
    openGuildMenu(event, {
        pin, read: reads.get(pin.address),
        invite: () => invite(pin),
        settings: settingsFor(pin.address),
        invites: actions && (() => openInviteManager(pin, actions)),
        edit: () => edit(pin),
        add: () => edit(),
        move: after => {
            settings.store.pins = settings.plain.pins.map(p => p.address === pin.address ? { ...p, after } : p);
        },
        leave: visit && mayLeave(pin.address) ? () => visit.leave(() => returnToRow(before)) : undefined,
        unpin: () => openModal(props => <Modal {...props} title={pin.name}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: props.onClose },
                { text: "Remove from sidebar", variant: "critical-primary", onClick: () => { unpin(pin); props.onClose(); } }
            ]}>
            <Paragraph>Remove this server from your sidebar? Your membership stays the same.</Paragraph>
        </Modal>)
    });
}

function Icon({ accountId, pin, active, open }: { accountId: string; pin: Pin; active: boolean; open: () => void; }) {
    const unread = React.useSyncExternalStore(subscribeUnreadBadges, () => hasUnreadBadge(accountId, pin.address));
    const mentions = React.useSyncExternalStore(subscribeUnreadBadges, () => mentionBadge(accountId, pin.address));
    const label = pin.name + " · Intercord · " + pin.address;
    // Join Discord's rail list. Its arrow keys would otherwise skip this server.
    const item = useRailItem("intercord-" + pin.address);
    return (
        <div className="ic-rail-item">
            <Tooltip text={label} position="right">
                {props => (
                    <button {...props} {...item} role="treeitem" className="ic-rail-icon" aria-label={label} aria-selected={active}
                        aria-description={mentions ? mentionLabel(mentions) : unread ? "Unread messages" : undefined} data-unread={unread || undefined} onClick={open}
                        onFocus={() => { props.onFocus?.(); item.onFocus?.(); }}
                        onContextMenu={event => serverMenu(event, pin)}>
                        <CommunityIcon rail account={accountId} address={pin.address} name={pin.name} />
                        <svg aria-hidden="true" viewBox="0 0 16 16">
                            <path d="M4 12 12 4M5 4h7v7" fill="none" stroke="currentColor" strokeWidth="2" />
                        </svg>
                        {mentions > 0 && <span className="ic-mention-count" aria-hidden="true">{mentionCount(mentions)}</span>}
                    </button>
                )}
            </Tooltip>
        </div>
    );
}

function Rail({ entries }: { entries: ReactNode[]; }) {
    const location = useStateFromStores([UserStore, SelectedGuildStore, SelectedChannelStore], () =>
        [UserStore.getCurrentUser()?.id, SelectedGuildStore.getGuildId(), SelectedChannelStore.getChannelId()].join("/"));
    const accountId = location.split("/")[0];
    const { pins } = settings.use(["pins"]);
    const [address, select] = useState("");
    const close = useCallback(() => select(""), []);
    const active = pins.find(pin => pin.address === address);
    // Runs at every sign-in and when an open community changes its name.
    const rememberJoined = useCallback((host: { origin: string; id: string; name: string; }) => {
        const bookmark = bookmarkFromAddress(pinForAddress(pins, address), host.origin, host.id, host.name, "joined", new Date().toISOString());
        const current = accountBookmarks(settings.plain.joinedCommunities, accountId);
        const before = current.find(row => row.origin === host.origin && row.communityId === host.id)?.name;
        const renamed = before !== undefined && renamePins(settings.plain.pins ?? [], address, before, host.name);
        if (renamed) settings.store.pins = renamed;
        settings.store.joinedCommunities = setAccountBookmarks(settings.plain.joinedCommunities, accountId, upsertCommunity(current, bookmark));
    }, [pins, address, accountId]);
    const rememberLeft = useCallback((host: { origin: string; id: string; name: string; }) => {
        const current = accountBookmarks(settings.plain.joinedCommunities, accountId);
        const timestamp = new Date().toISOString();
        void forgetIcon(address, accountId);
        const fallback = bookmarkFromAddress(pinForAddress(pins, address), host.origin, host.id, host.name, "left", timestamp);
        settings.store.joinedCommunities = setAccountBookmarks(settings.plain.joinedCommunities, accountId,
            markCommunityLeft(current, host.origin, host.id, timestamp, fallback));
    }, [pins, address, accountId]);
    useLayoutEffect(close, [location, close]);
    useLayoutEffect(() => keepOnlyAccount(accountId || undefined), [accountId]);
    // A clicked alert opens its community. That view then opens the channel.
    useLayoutEffect(() => subscribePlaces(() => {
        const place = wantedPlace();
        if (place?.accountId === accountId && pins.some(pin => pin.address === place.address)) select(place.address);
    }), [accountId, pins]);
    useLayoutEffect(() => { if (!active) close(); }, [!!active, close]);
    useLayoutEffect(() => onReturnToCall(target => select(target.address)), []);
    return <>
        {interleave(entries, pins, pin => <Icon key={"intercord:" + pin.address} accountId={accountId} pin={pin}
            active={address === pin.address} open={() => select(pin.address)} />)}
        {active && accountId && <ErrorBoundary key={accountId + ":" + address} onError={close}>
            <Workspace reads={reads} pin={active} accountId={accountId} onClose={close} onMenu={event => serverMenu(event, active)} onInvite={() => invite(active)}
                onJoined={rememberJoined} onLeft={rememberLeft} />
        </ErrorBoundary>}
    </>;
}

function pinForAddress(pins: readonly Pin[], address: string) {
    return pins.find(pin => pin.address === address)?.address ?? address;
}

export default definePlugin({
    name: "Intercord",
    description: "Browse self-hosted servers alongside your Discord servers.",
    dependencies: ["UserSettingsAPI"],
    authors: [{ name: "Intercord", id: 0n }],
    settings,
    patches: [...nativeMessagePatches, ...messageMenuPatches, replyBarPatch, sidebarPatch, memberListPatch, groupIconPatch, channelMenuPatch, channelCurrentPatch, inviteChoicePatch, inviteListboxPatch, voicePanelPatch, {
        find: ".setGuildsTree(",
        replacement: { match: groupMap, replace: "$self.renderRail($&)" }
    }, {
        find: "Resize Sidebar",
        group: true,
        replacement: [
            {
                match: /"div",\{(?=\.\.\.\i,children:\(0,\i\.jsx\)\(\i,\{\}\)\}\),.{0,90}role:"separator")/,
                replace: '$self.DiscordSlot,{intercordSlot:"sidebar",'
            },
            {
                match: /"div",\{(?=className:\i\.\i,"data-collapsed":!1,children:\(0,\i\.jsxs\)\(\i\.\i\.Provider)/,
                replace: '$self.DiscordSlot,{intercordSlot:"page",'
            }
        ]
    }, {
        find: "testShouldSkipTutorial",
        replacement: {
            match: /class \i extends \i\.PureComponent\{(?=static contextType=\i\.\i;_list=null;unreadTopRef=)/,
            replace: "$&static{$self.bindList(this.prototype.renderList)}"
        }
    }, {
        find: "Missing channel in Channel.renderChat",
        group: true,
        replacement: [{
            match: /class \i extends \i\.PureComponent\{(?=state=\{topicExpanded:)/,
            replace: "$&static{$self.bindChannelView(this.prototype.render)}"
        }, channelExperimentPatch]
    }, {
        find: "testShouldSkipTutorial",
        group: true,
        replacement: [
            {
                match: /(\i\.memo)(?=\(function\(\i\)\{let \i,\{channel:\i,connectChannelDragSource:\i,connectChannelDropTarget:\i,disableManageChannels:\i,position:\i,sortingPosition:\i,hideIcon:)/,
                replace: "$self.captureCategory($1)"
            },
            {
                match: /(sortingPosition:\i,hideIcon:.{0,240}?,(\i)=\(0,\i\.\i\)\(\[\i\.\i\],\(\)=>\i\.\i\.isCollapsed\(\i\.id\)\).{0,230}?;)(let \i=\i\.useCallback\(\(\)=>\{)/,
                replace: "$1const icCategory=arguments[0].intercord;if(icCategory)$2=icCategory.collapsed;$3if(icCategory)return icCategory.onToggle();"
            }
        ]
    }, {
        // Only the server menu takes hideSettings this way. Its assertion text is gone in newer builds.
        find: /function \i\(\i\)\{var \i;let [^{}]{0,60}\{[^{}]{0,80}hideSettings:\i[,}]/,
        replacement: {
            match: /function (\i)\(\i\)\{(?=var \i;let [^{}]{0,60}\{[^{}]{0,80}hideSettings:\i[,}])/,
            replace: "$self.bindGuildMenu($1);$&"
        }
    }],
    start() {
        SettingsPlugin.customEntries.push({ key: settingsKey, title: "Intercord", Component: SettingsPage, Icon: CogWheel });
    },
    flux: { LOGOUT: () => keepOnlyAccount() },
    stop() {
        SettingsPlugin.customEntries = SettingsPlugin.customEntries.filter(({ key }) => key !== settingsKey);
        keepOnlyAccount();
    },
    bindNativeMessage,
    bindReplyBar,
    bindMessageMenu,
    bindChannelMenu,
    bindMemberList,
    groupIcon,
    bindSidebar,
    bindGuildMenu,
    captureCategory,
    bindChannelView,
    bindList,
    DiscordSlot,
    renderVoicePanel: () => <ErrorBoundary noop><VoicePanel /></ErrorBoundary>,
    renderRail(entries: ReactNode[]) {
        return (
            <ErrorBoundary fallback={() => <>{entries}</>}>
                <Rail entries={entries} />
            </ErrorBoundary>
        );
    }
});
