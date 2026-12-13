import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import { AccessibilityStore, Popout, useCallback, useMemo, useRef, useStateFromStores } from "@webpack/common";
import type { MouseEvent, ReactNode } from "react";

import type { Member } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import { MemberRoles, openMemberMenu } from "./MemberRoles";

export const memberListPatch = {
    find: "_firstApplicationIdOccurrences=null",
    replacement: {
        match: /class \i extends \i\.Component\{(?=_list=null;_firstApplicationIdOccurrences=null;)/,
        replace: "$&static{$self.bindMemberList(this.prototype.render)}"
    }
};

type Render = () => ReactNode;
let render: Render | undefined;
export function bindMemberList(method: Render) {
    render = method;
}

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");
const members = findCssClassesLazy("membersGroup", "membersGroupName", "container", "member");
const rowStyle = findCssClassesLazy("member", "memberInner", "username");
const Group = findComponentByCodeLazy("roleId:", "new Intl.NumberFormat(", "imageUrl:", ".UNKNOWN?");
const Row = findComponentByCodeLazy("nameplate:", "avatarClassName:", "selectedClassName:");
const useListNavigator = findByCodeLazy("focusLastVisibleItem()", "focusedItemId()");
const ListNavigatorProvider = findComponentByCodeLazy(".Provider,{value:", "containerProps:{onKeyDown:", ".useMemo(");
const useListItem = findByCodeLazy('role:"listitem"', ".useContext(", ".useLayoutEffect(", ".useState(-1)");
const space = findByCodeLazy("getComputedStyle(document.documentElement).getPropertyValue(`--space-");

interface Props {
    people: Member[];
    find: (name: string) => void;
    channelName?: string;
}

interface MemberScroller {
    scrollToTop(options: { callback: () => void; }): void;
    scrollToBottom(options: { callback: () => void; }): void;
}

function MemberRow({ person, index, find }: Pick<Props, "find"> & { person: Member; index: number; }) {
    const item = useListItem(String(index));
    const target = useRef<HTMLDivElement>(null);
    return <Popout targetElementRef={target} position="left" renderPopout={() =>
        <MemberRoles member={person} avatar={<MemberAvatar member={person} size={40} />} find={find} />}>
        {(trigger, { isShown }) => <Row {...item} {...trigger} ref={target} selected={isShown}
            className={classes(members.member, rowStyle.member)} innerClassName={rowStyle.memberInner}
            onContextMenu={(event: MouseEvent) => openMemberMenu(event, person, find)}
            avatar={<MemberAvatar member={person} size={32} />}
            name={<bdi className={rowStyle.username} style={{ color: person.color }}>{person.name}</bdi>} />}
    </Popout>;
}

export function MemberList({ people, find, channelName = "Intercord" }: Props) {
    const groups = useMemo(() => {
        const names = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
        return Array.from(Map.groupBy(people, person => person.roleId ?? person.role), ([id, users]) => {
            const { role: title, roles } = users[0];
            const position = roles?.find(role => role.id === id)?.position ?? -1;
            users.sort((a, b) => names.compare(a.name, b.name) || a.id.localeCompare(b.id));
            return { id, title, position, users, count: users.length };
        }).sort((a, b) => b.position - a.position);
    }, [people]);
    const channel = useMemo(() => makeChannel({ id: "0", type: 0, guild_id: "0", name: channelName }), [channelName]);
    const listRef = useRef<MemberScroller>(null);
    const isEnabled = useStateFromStores([AccessibilityStore], () => AccessibilityStore.keyboardModeEnabled);
    const scroll = useCallback((edge: "scrollToTop" | "scrollToBottom") => new Promise<void>(resolve => {
        if (!listRef.current) return resolve();
        listRef.current[edge]({ callback: () => requestAnimationFrame(() => resolve()) });
    }), []);
    const navigator = useListNavigator({
        id: "intercord-members", isEnabled,
        scrollToStart: useCallback(() => scroll("scrollToTop"), [scroll]),
        scrollToEnd: useCallback(() => scroll("scrollToBottom"), [scroll])
    });
    if (!render) throw new Error("Discord member list renderer unavailable");
    // Only run the list's render method. Its lifecycle subscribes to Discord's
    // gateway and reports visible members, and its scroll handler repeats both.
    const list = render.call({
        props: { channel, groups, listRef, listId: navigator.id, sectionHeight: 18 + space("lg") + space("xxs") },
        getRowHeightComputer: () => 42,
        handleScroll: () => {},
        renderSection: ({ section }: { section: number; }) => {
            const { id, title, count } = groups[section];
            return <Group key={id} title={title} count={count} className={members.membersGroup} />;
        },
        renderRow: ({ section, row, rowIndex }: { section: number; row: number; rowIndex: number; }) => {
            const person = groups[section].users[row];
            return <MemberRow key={person.id} person={person} index={rowIndex} find={find} />;
        }
    });
    return <div className={classes(members.container, "ic-members")}>
        <ListNavigatorProvider navigator={navigator}>
            {people.length ? list : <div className="ic-status">No members listed</div>}
        </ListNavigatorProvider>
    </div>;
}
