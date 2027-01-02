import { classes } from "@utils/misc";
import { findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";
import { React, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { MouseEvent, ReactElement, ReactNode } from "react";

import { categoryKey, type ViewIds } from "./viewIds";
import { BANNER_HEIGHT } from "./useBanner";
import { Category } from "./Category";
import { type ManageChannels, openCategoryMenu } from "./ChannelAdminMenu";
import { openChannelMenu } from "./ChannelMenu";
import type { Channel, Member } from "./chat";
import type { Category as CategoryEntry } from "./memberDirectory";
import { RowNavigatorProvider, useKeptFocus, useRowNavigator } from "./listNavigator";
import type { Reads } from "./memberReads";
import { hasCalls } from "./stageScreen";
import { useCallIn } from "./voiceJoin";
import { peopleHeight, VoicePeople } from "./VoicePeople";
import { mentionCount, mentionLabel } from "./unreadBadge";

const BasicChannelRow = findComponentByCodeLazy("renderIcon:", "showUnread:", "trailing:");
const modes = findCssClassesLazy("modeMuted", "modeUnreadImportant", "modeSelected");
const TextIcon = findExportedComponentLazy("TextIcon");
const AnnouncementsIcon = findExportedComponentLazy("AnnouncementsIcon");
const VoiceIcon = findExportedComponentLazy("VoiceNormalIcon");
const StageIcon = findExportedComponentLazy("StageIcon");
const BrowseIcon = findExportedComponentLazy("ChannelListMagnifyingGlassIcon");
const PinIcon = findExportedComponentLazy("PinIcon");
const ThreadIcon = findExportedComponentLazy("ThreadIcon");

export const iconOf = ({ type }: Channel) => type === "announcement" ? AnnouncementsIcon : type === "voice" ? VoiceIcon : type === "stage" ? StageIcon : TextIcon;

// The overlay uses buttonProps for the focused element. Top-level aria-current
// is discarded before it reaches that element.
export const channelCurrentPatch = {
    find: /showUnread:\i=!1,ref:\i,"aria-label":\i,\.\.\.\i/,
    replacement: {
        match: /(showUnread:\i=!1,ref:\i,"aria-label":\i,\.\.\.(\i)\}=.{0,340}?buttonProps:\{\.\.\.\i,id:\i,role:"button")/,
        replace: '$1,"aria-current":$2["aria-current"]'
    }
};

interface Props {
    ids: ViewIds;
    accountId: string;
    address: string;
    onInvite: () => void;
    read: Reads;
    channels: Channel[];
    // Signed-in members only. Without it, a category exists through its channels.
    categories?: CategoryEntry[];
    selected: string;
    select: (channel: Channel) => void;
    manage?: ManageChannels;
    members?: Member[];
    // Channels with something new in a private thread of this member.
    newThreads?: ReadonlySet<string>;
    // What the list shows, if the community has onboarding and not all is shown.
    listed?: ReadonlySet<string>;
    browse?: { label: string; open: () => void; selected: boolean; waiting: boolean; };
    // Set while a banner is above the list. It hears how far the list is scrolled.
    banner?: (top: number) => void;
}

// The header is over the top of the banner, and the list begins below that.
const BANNER_SPACE = BANNER_HEIGHT - 48 + 8;

interface Position { section: number; row: number; }
interface Scroller {
    scrollToIndex(options: Position & { animate: boolean; }): void;
    getScrollerNode?(): HTMLElement | null;
    scrollToTop(options: { callback: () => void; }): void;
    scrollToBottom(options: { callback: () => void; }): void;
}

// Reuse the guild list's virtualizer and its navigation/scroller composition.
// Supply local rows in place of the Discord store and its acknowledgement callbacks.
let renderList: (() => ReactNode) | undefined;

// The virtualizer pads its list with boxes, which a ul may not hold. A div with
// the list role may, and the rows stay list items.
function plainList(list: ReactNode) {
    const render = (list as ReactElement<{ children?: unknown; }>).props?.children;
    if (typeof render !== "function") return list;
    return React.cloneElement(list as ReactElement<{ children: unknown; }>, {
        children: (props: unknown) => React.cloneElement(render(props), { innerTag: "div", innerRole: "list" })
    });
}

export function bindList(render: () => ReactNode) {
    renderList = render;
}

const kinds: Partial<Record<Channel["type"], string>> = { announcement: "announcement", forum: "forum", voice: "voice", stage: "stage" };
const scrollKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function watchScrollInput(node: HTMLElement, mark: () => void) {
    const wheel = (event: WheelEvent) => { if (event.deltaY && !event.ctrlKey) mark(); };
    const key = (event: KeyboardEvent) => { if (!event.altKey && scrollKeys.has(event.key)) mark(); };
    const pointer = (event: PointerEvent) => {
        if (event.target !== node || event.button !== 0 || node.scrollHeight <= node.clientHeight) return;
        const left = node.getBoundingClientRect().left + node.clientLeft;
        if (event.clientX < left || event.clientX >= left + node.clientWidth) mark();
    };
    const options = { capture: true, passive: true };
    node.addEventListener("wheel", wheel, options);
    node.addEventListener("touchmove", mark, options);
    node.addEventListener("pointerdown", pointer, options);
    node.addEventListener("keydown", key, options);
    return () => {
        node.removeEventListener("wheel", wheel, options);
        node.removeEventListener("touchmove", mark, options);
        node.removeEventListener("pointerdown", pointer, options);
        node.removeEventListener("keydown", key, options);
    };
}

// Channels without a category come first, as in Discord. Then every category in
// order, with or without channels.
export function sections(channels: Channel[], categories?: CategoryEntry[]) {
    const groups = Map.groupBy(channels, categoryKey);
    if (!categories) return Array.from(groups, ([key, items]) => ({ key, name: items[0].category, items }));
    const listed = categories.map(({ id, name }) => ({ key: id, name, items: groups.get(id) ?? [] }));
    for (const { key } of listed) groups.delete(key);
    return [...Array.from(groups, ([key, items]) => ({ key, name: items[0].category, items })), ...listed];
}

export function GuildChannels({ ids, accountId, address, onInvite, read, channels, categories, selected, select, manage, members = [], newThreads, listed, browse, banner }: Props) {
    // The host names nobody in the other channels.
    const call = useCallIn(accountId, address);
    const [collapsed, setCollapsed] = useState(new Set<string>());
    // As in Discord, a channel outside the list is there while it is open or has a mention.
    const shown = (c: Channel) => !listed || listed.has(c.id) || c.id === selected || !!read.mentions?.has(c.id) || !!newThreads?.has(c.id) || c.id === call?.place?.channelId;
    const all = sections(listed ? channels.filter(shown) : channels, categories).filter(({ items }) => !listed || items.length).map(({ key, name, items }) => ({
        key, name, // As in Discord, a channel with a mention stays in a closed category, also when muted.
        items: items.filter(c => c.id === selected || read.mentions?.has(c.id) || (!collapsed.has(key) && !(read.hideMuted && read.muted.has(c.id))))
            .sort((a, b) => Number(read.pinned.has(b.id)) - Number(read.pinned.has(a.id)))
    }));
    // No category has this key, because of the space.
    const groups = browse ? [{ key: " browse", name: "", items: [] }, ...all] : all;
    const isBrowse = (section: number) => !!browse && section === 0;
    const scroller = useRef<Scroller | null>(null);
    const navigator = useRowNavigator({ id: "intercord-channels", scroller, defaultFocused: "ic-channel-" + selected });
    const latestGroups = useRef(groups);
    useLayoutEffect(() => {
        latestGroups.current = groups;
    }, [groups]);
    useLayoutEffect(() => {
        const show = () => {
            const groups = latestGroups.current;
            const section = groups.findIndex(g => g.items.some(c => c.id === selected));
            if (section < 0) return false;
            const row = groups[section].items.findIndex(c => c.id === selected);
            scroller.current?.scrollToIndex?.({ section, row, animate: false });
            return true;
        };
        const node = scroller.current?.getScrollerNode?.();
        const visible = (node: HTMLElement | null | undefined) => {
            const row = document.getElementById("ic-channel-" + selected);
            if (!node || !row || !node.contains(row)) return false;
            const bounds = row.getBoundingClientRect();
            const viewport = node.getBoundingClientRect();
            return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
        };
        if (!show() || visible(node)) return;
        // A newly mounted list may ignore the first call until it has been measured.
        // Layout can clamp the scroll offset before the next frame. Only input is a reason to yield.
        let userScrolled = false;
        const stop = node && watchScrollInput(node, () => { userScrolled = true; });
        const frame = requestAnimationFrame(() => {
            stop?.();
            if (!userScrolled && !visible(scroller.current?.getScrollerNode?.())) show();
        });
        return () => {
            stop?.();
            cancelAnimationFrame(frame);
        };
    }, [selected]);

    useLayoutEffect(() => {
        const node = scroller.current?.getScrollerNode?.();
        if (!banner || !node) return;
        const tell = () => banner(node.scrollTop);
        tell();
        node.addEventListener("scroll", tell, { passive: true });
        return () => node.removeEventListener("scroll", tell);
    }, [banner]);

    const renderSection = (place: Position) => {
        // The header is an item of the list, so a screen reader must not see a box around it.
        const header = renderHeader(place);
        return banner && place.section === 0 ? <div key="banner" role="presentation" style={{ paddingTop: BANNER_SPACE }}>{header}</div> : header;
    };
    const renderHeader = ({ section }: Position) => {
        if (isBrowse(section)) return null;
        const { key, name } = groups[section];
        const header = <Category section={section} key={key} id={ids.category(key)} guildId={ids.guild} name={name} collapsed={collapsed.has(key)} onToggle={() => {
            setCollapsed(current => {
                const next = new Set(current);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
            });
        }} />;
        if (!manage || !categories?.some(({ id }) => id === key)) return header;
        // Before Discord's own handler, whose menu is for its servers.
        return <div key={key} onContextMenuCapture={event => openCategoryMenu(event, key, manage)}>{header}</div>;
    };
    const hasPeople = (channel: Channel) => hasCalls(channel.type) && channel.id === call?.place?.channelId && call.participants.size > 0;
    const renderRow = ({ section, row }: Position) => {
        if (isBrowse(section)) return <BasicChannelRow key="browse" id="ic-browse-channels" className="ic-channel" text={browse!.label}
            aria-label={browse!.label + (browse!.waiting ? ", questions to answer" : "")} selected={browse!.selected} aria-current={browse!.selected ? "page" : undefined}
            trailing={browse!.waiting && <span className="ic-thread-mark" aria-hidden>●</span>}
            renderIcon={(className: string) => <BrowseIcon size="custom" width={20} height={20} className={className} color="currentColor" aria-hidden />}
            onClick={browse!.open} />;
        const channel = groups[section].items[row];
        if (!channel) return null;
        const muted = read.muted.has(channel.id);
        const unread = read.unread.has(channel.id);
        const mentions = read.mentions?.get(channel.id) ?? 0;
        const showUnread = unread && channel.id !== selected && !muted;
        const Icon = iconOf(channel);
        const entry = <BasicChannelRow key={channel.id} id={"ic-channel-" + channel.id} selected={channel.id === selected}
            text={channel.name} aria-label={`${mentions ? mentionLabel(mentions) + ", " : showUnread ? "unread, " : ""}${newThreads?.has(channel.id) ? "new messages in a thread, " : ""}${channel.name} (${kinds[channel.type] ?? "text"} channel)`}
            aria-current={channel.id === selected ? "page" : undefined} className={classes("ic-channel", muted && modes.modeMuted, showUnread && modes.modeUnreadImportant)}
            showUnread={showUnread}
            trailing={<>
                {read.pinned.has(channel.id) && <PinIcon size="xs" color="currentColor" aria-hidden />}
                {newThreads?.has(channel.id) && <span className="ic-thread-mark" aria-hidden><ThreadIcon size="xs" color="currentColor" /></span>}
                {mentions > 0 && <span className="ic-mention-count" aria-hidden>{mentionCount(mentions)}</span>}
            </>}
            onContextMenu={(event: MouseEvent) => openChannelMenu(event, { address, channel, read, unread, onInvite, manage })}
            renderIcon={(className: string) => <Icon size="custom" width={20} height={20} className={className} color="currentColor" aria-hidden />}
            onClick={() => select(channel)} />;
        if (!call || !hasPeople(channel)) return entry;
        // The rows are list items of one list, so the people are one more item.
        return <React.Fragment key={channel.id}>
            {entry}
            <div role="listitem"><VoicePeople call={call} members={members} name={channel.name} /></div>
        </React.Fragment>;
    };
    useKeptFocus(navigator, "data-list-item-id", groups.flatMap(({ key, items }, section) => [isBrowse(section) ? "ic-browse-channels" : ids.category(key), ...items.map(c => "ic-channel-" + c.id)])
        .map(id => navigator.id + "___" + id));
    if (!renderList) throw new Error("Discord guild list renderer unavailable");
    const { ref, tabIndex, onKeyDown } = navigator.containerProps;
    const list = renderList.call({
        props: { guildChannels: { getSections: () => groups.map(g => Math.max(g.items.length, 1)) } },
        context: { tabIndex, onKeyDown },
        setListRef: (list: Scroller | null) => {
            scroller.current = list;
            ref.current = list?.getScrollerNode?.() ?? null;
        },
        renderSection, renderRow,
        getSectionHeight: (section: number) => (isBrowse(section) ? 0 : 40) + (banner && section === 0 ? BANNER_SPACE : 0), getRowHeight: (section: number, row = 0) => {
            if (isBrowse(section)) return 34;
            const channel = groups[section].items[row];
            return channel ? 34 + (call && hasPeople(channel) ? peopleHeight(call) : 0) : 0;
        }, getSectionFooterHeight: () => 0,
        renderSectionFooter: () => null,
        getAnchorId: (section: number, row?: number) => row == null ? groups[section]?.key : groups[section]?.items[row]?.id
    });
    return <RowNavigatorProvider navigator={navigator}>{plainList(list)}</RowNavigatorProvider>;
}
