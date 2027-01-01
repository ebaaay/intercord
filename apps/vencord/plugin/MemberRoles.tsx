import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { copyWithToast } from "@utils/discord";
import { findComponentByCodeLazy } from "@webpack";
import { ContextMenuApi, Dialog, Menu, useMemo } from "@webpack/common";
import type { MouseEvent, ReactNode } from "react";

import { ColoredName } from "./ColoredName";
import type { ViewIds } from "./viewIds";
import type { Member } from "./chat";
import { canChangeOwnership, ownershipItem } from "./Ownership";
import { canRemoveFromThread, threadRemovalItem } from "./ThreadRemoval";
import { type MenuOrigin, useCanModerate, useMemberRoleItems, useModerationItems } from "./ModerationMenu";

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
    from: MenuOrigin;
}

export function MemberRoles({ ids, member, avatar, find, from }: Props) {
    const roleItems = useMemberRoleItems(ids, member.id);
    const moderates = useCanModerate(ids, member.id);
    const guild = useMemo(() => ({ id: ids.guild, features: new Set<string>() }), [ids]);
    const roles = useMemo(() => {
        const assigned = member.roles ?? [{ id: member.role, name: member.role, position: 1, color: member.color }];
        return assigned.map(({ id, name, position, color }) => ({
            id: ids.role(id), name, position, color: color ? parseInt(color.slice(1), 16) : 0
        }));
    }, [ids, member]);

    return <Dialog className="ic-member-popout" aria-label={member.name}
        onContextMenuCapture={event => openMemberMenu(event, member, find, ids, from)}>
        <div className="ic-member-heading">
            {avatar}
            <Heading tag="h3" className="ic-ellipsis">
                <bdi><ColoredName member={member} /></bdi>
            </Heading>
        </div>
        {roles.length > 0 && <ErrorBoundary fallback={() => <div>{roles.map(role => role.name).join(", ")}</div>}>
            {/* Discord sets an orientation, which a list may not have. */}
            <div ref={node => { node?.querySelector('[role="list"]')?.removeAttribute("aria-orientation"); }}>
                <RoleList guild={guild} roles={roles} />
            </div>
        </ErrorBoundary>}
        {member.profile && <MemberClaim member={member} />}
        {!!roleItems.length && <Button size="small" variant="secondary" aria-haspopup="menu" onClick={event =>
            ContextMenuApi.openContextMenu(event, () => <MemberMenu ids={ids} member={member} find={find} from={from} rolesOnly />)
        }>Roles</Button>}
        {(moderates || canChangeOwnership(ids, member.id) || canRemoveFromThread(ids, member.id)) && <Button size="small" variant="secondary" aria-haspopup="menu"
            onClick={event => openMemberMenu(event, member, find, ids, from)}>{moderates ? "Moderate" : "More"}</Button>}
    </Dialog>;
}

// The names as the community gives them, and the account that they are said to
// belong to. The account ID tells people apart; a name does not.
function MemberClaim({ member: { discordId, profile = {} } }: { member: Member; }) {
    return <div className="ic-member-claim">
        {profile.global_name !== undefined && <div>Display name: <bdi>{profile.global_name}</bdi></div>}
        {profile.username !== undefined && <div>User name: <bdi>@{profile.username}</bdi></div>}
        {discordId && <div>Discord ID {discordId}</div>}
        <div>This community says so. Nobody has checked that.</div>
    </div>;
}

function MemberMenu({ ids, member, find, from, rolesOnly }: Omit<Props, "avatar"> & { rolesOnly?: boolean; }) {
    const roles = useMemberRoleItems(ids, member.id);
    const moderation = useModerationItems(ids, member, from);
    if (rolesOnly) return <Menu.Menu navId="intercord-member-roles" onClose={ContextMenuApi.closeContextMenu}>{roles}</Menu.Menu>;
    return <Menu.Menu navId="intercord-member" onClose={ContextMenuApi.closeContextMenu}>
        <Menu.MenuItem id="filter" label={`Messages by ${member.name}`} action={() => find({ authorId: member.id })} />
        <Menu.MenuItem id="copy-name" label="Copy name" action={() => copyWithToast(member.name)} />
        <Menu.MenuItem id="copy-id" label="Copy Intercord ID" action={() => copyWithToast(member.id)} />
        {threadRemovalItem(ids, member, from)}
        {moderation}
        {ownershipItem(ids, member, from)}
        {!!roles.length && <Menu.MenuItem id="ic-member-roles" label="Roles">{roles}</Menu.MenuItem>}
    </Menu.Menu>;
}

export function openMemberMenu(event: MouseEvent, member: Member, find: Props["find"], ids: ViewIds, from: MenuOrigin = {}) {
    event.preventDefault();
    event.stopPropagation();
    ContextMenuApi.openContextMenu(event, () => <MemberMenu ids={ids} member={member} find={find} from={from} />);
}
