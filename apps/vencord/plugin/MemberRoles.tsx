import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { copyWithToast } from "@utils/discord";
import { findComponentByCodeLazy } from "@webpack";
import { ContextMenuApi, Dialog, Menu, useMemo } from "@webpack/common";
import type { MouseEvent, ReactNode } from "react";

import type { ViewIds } from "./viewIds";
import type { Member } from "./chat";

// The invite view renders Discord's read-only role pills from supplied data.
// The profile variant instead resolves assignments through GuildRoleStore.
const RoleList = findComponentByCodeLazy("invite-roles-", "disableBorderColor:", "canRemove:");

export type MessageQuery = string | { authorId: string; };
export type FindMessages = (query: MessageQuery) => void;

interface Props {
    ids: ViewIds;
    member: Member;
    avatar: ReactNode;
    find: FindMessages;
}

export function MemberRoles({ ids, member, avatar, find }: Props) {
    const guild = useMemo(() => ({ id: ids.guild, features: new Set<string>() }), [ids]);
    const roles = useMemo(() => {
        const assigned = member.roles ?? [{ id: member.role, name: member.role, position: 1, color: member.color }];
        return assigned.map(({ id, name, position, color }) => ({
            id: ids.role(id), name, position, color: color ? parseInt(color.slice(1), 16) : 0
        }));
    }, [ids, member]);

    return <Dialog className="ic-member-popout" aria-label={member.name}
        onContextMenuCapture={event => openMemberMenu(event, member, find)}>
        <div className="ic-member-heading">
            {avatar}
            <Heading tag="h3" className="ic-ellipsis" style={{ color: member.color }}>
                <bdi>{member.name}</bdi>
            </Heading>
        </div>
        {roles.length > 0 && <ErrorBoundary fallback={() => <div>{roles.map(role => role.name).join(", ")}</div>}>
            <RoleList guild={guild} roles={roles} />
        </ErrorBoundary>}
        {member.account && <Paragraph size="sm" className="ic-member-account">
            {member.hostName && <>This name comes from your Discord app. The community knows only the ID and calls them <bdi>{member.hostName}</bdi>. </>}
            User ID: {member.account}
        </Paragraph>}
    </Dialog>;
}

export function openMemberMenu(event: MouseEvent, member: Member, find: Props["find"]) {
    event.preventDefault();
    event.stopPropagation();
    ContextMenuApi.openContextMenu(event, () => (
        <Menu.Menu navId="intercord-member" onClose={ContextMenuApi.closeContextMenu}>
            <Menu.MenuItem id="filter" label={`Messages by ${member.name}`} action={() => find({ authorId: member.id })} />
            <Menu.MenuItem id="copy-name" label="Copy name" action={() => copyWithToast(member.name)} />
            <Menu.MenuItem id="copy-id" label="Copy Intercord ID" action={() => copyWithToast(member.id)} />
            {member.account && <Menu.MenuItem id="copy-account" label="Copy User ID" action={() => copyWithToast(member.account!)} />}
        </Menu.Menu>
    ));
}
