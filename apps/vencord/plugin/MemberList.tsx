import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import { Popout, useMemo, useRef } from "@webpack/common";
import type { MouseEvent, ReactNode } from "react";

import type { ViewIds } from "./viewIds";
import type { ChannelRecord } from "./ChannelView";
import type { Member, Role } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import { ColoredName } from "./ColoredName";
import { RowNavigatorProvider, useKeptFocus, useListItem, useRowNavigator } from "./listNavigator";
import { type FindMessages, MemberRoles, openMemberMenu } from "./MemberRoles";
import { useGroupIcon } from "./RoleIcon";
import { returnToRow } from "./rowFocus";

export const memberListPatch = {
    find: "_firstApplicationIdOccurrences=null",
    replacement: {
        match: /class \i extends \i\.Component\{(?=_list=null;_firstApplicationIdOccurrences=null;)/,
        replace: "$&static{$self.bindMemberList(this.prototype.render)}"
    }
};

// The heading of a group looks for the role's icon in Discord's own servers.
export const groupIconPatch = {
    find: /roleId:\i,guildId:\i,size:16\}\),\i=.{0,80}new Intl\.NumberFormat\(/,
    replacement: {
        match: /\(0,\i\.\i\)\(\{roleId:\i,guildId:\i,size:16\}\)/,
        replace: "$self.groupIcon(arguments[0],$&)"
    }
};
export const groupIcon = ({ intercordIcon }: { intercordIcon?: unknown; }, own: unknown) => intercordIcon ?? own;

type Render = () => ReactNode;
let render: Render | undefined;
export function bindMemberList(method: Render) {
    render = method;
}

const members = findCssClassesLazy("membersGroup", "membersGroupName", "container", "member");
const rowStyle = findCssClassesLazy("member", "memberInner", "username");
const Group = findComponentByCodeLazy("roleId:", "new Intl.NumberFormat(", "imageUrl:", ".UNKNOWN?");
const Row = findComponentByCodeLazy("nameplate:", "avatarClassName:", "selectedClassName:");
const rowState = findCssClassesLazy("nameplated", "highlighted", "selected", "clickable");
const space = findByCodeLazy("getComputedStyle(document.documentElement).getPropertyValue(`--space-");

interface Props {
    people: Member[];
    find: FindMessages;
    channel: ChannelRecord;
    ids: ViewIds;
}

interface MemberScroller {
    scrollToTop(options: { callback: () => void; }): void;
    scrollToBottom(options: { callback: () => void; }): void;
}

function GroupHeading({ ids, role, title, count }: Pick<Props, "ids"> & { role?: Role; title: string; count: number; }) {
    // Discord's menu for the picture would offer its address.
    return <div role="listitem" onContextMenuCapture={event => event.stopPropagation()}>
        <Group title={title} count={count} className={members.membersGroup} intercordIcon={useGroupIcon(ids, role)} />
    </div>;
}

function MemberRow({ ids, person, index, find }: Pick<Props, "ids" | "find"> & { person: Member; index: number; }) {
    const item = useListItem(String(index));
    const target = useRef<HTMLDivElement>(null);
    const restoreFocus = () => returnToRow(target.current);
    return <Popout targetElementRef={target} position="left" renderPopout={({ closePopout }) =>
        <MemberRoles ids={ids} member={person} avatar={<MemberAvatar member={person} size={40} />} find={find}
            from={{ close: closePopout, restoreFocus }} />}>
        {(trigger, { isShown }) => <Row {...item} {...trigger} ref={target} data-ic-member={person.id}
            // A list item may be neither selected nor expanded, so show the open row by its style alone.
            aria-expanded={undefined} aria-haspopup="dialog"
            className={classes(members.member, rowStyle.member, isShown && rowState.selected)} innerClassName={rowStyle.memberInner}
            onContextMenu={(event: MouseEvent) => openMemberMenu(event, person, find, ids, { restoreFocus })}
            avatar={<MemberAvatar member={person} size={32} />}
            name={<bdi className={rowStyle.username}><ColoredName member={person} /></bdi>} />}
    </Popout>;
}

export function MemberList({ ids, people, find, channel }: Props) {
    const groups = useMemo(() => {
        const names = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
        return Array.from(Map.groupBy(people, person => person.roleId ?? person.role), ([id, users]) => {
            const { role: title, roles } = users[0];
            const role = roles?.find(role => role.id === id), position = role?.position ?? -1;
            users.sort((a, b) => names.compare(a.name, b.name) || a.id.localeCompare(b.id));
            return { id, title, role, position, users, count: users.length };
        }).sort((a, b) => b.position - a.position);
    }, [people]);
    const listRef = useRef<MemberScroller>(null);
    const navigator = useRowNavigator({ id: "intercord-members", scroller: listRef });
    useKeptFocus(navigator, "data-ic-member", groups.flatMap(({ users }) => users.map(({ id }) => id)));
    if (!render) throw new Error("Discord member list renderer unavailable");
    // Only run the list's render method. Its lifecycle subscribes to Discord's
    // gateway and reports visible members, and its scroll handler repeats both.
    const list = render.call({
        props: { channel, groups, listRef, listId: navigator.id, sectionHeight: 18 + space("lg") + space("xxs") },
        getRowHeightComputer: () => 42,
        handleScroll: () => {},
        renderSection: ({ section }: { section: number; }) => {
            const { id, title, role, count } = groups[section];
            // A list may only hold list items. The heading stays inside one.
            return <GroupHeading key={id} {...{ ids, role, title, count }} />;
        },
        renderRow: ({ section, row, rowIndex }: { section: number; row: number; rowIndex: number; }) => {
            const person = groups[section].users[row];
            return <MemberRow ids={ids} key={person.id} person={person} index={rowIndex} find={find} />;
        }
    });
    return <div className={classes(members.container, "ic-members")} onKeyDown={event => {
        if (event.defaultPrevented || event.key !== "Tab" || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        if (!(event.target instanceof HTMLElement) || !event.target.matches("[data-ic-member]")) return;
        const toggle = event.currentTarget.closest(".ic-community")
            ?.querySelector<HTMLElement>(".ic-member-toggle :is(button, [role=button])");
        if (!toggle) return;
        event.preventDefault();
        toggle.focus();
    }}>
        <RowNavigatorProvider navigator={navigator}>
            {people.length ? list : <div className="ic-status">No members listed</div>}
        </RowNavigatorProvider>
    </div>;
}
