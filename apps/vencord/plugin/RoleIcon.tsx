import ErrorBoundary from "@components/ErrorBoundary";
import { findByPropsLazy, findComponentByCodeLazy } from "@webpack";
import { useMemo } from "@webpack/common";

import type { Member, Role } from "./chat";
import { useExpressionPicture } from "./CustomEmoji";
import type { Pictures } from "./expressionPictures";
import type { ViewIds } from "./viewIds";

// Discord's own small picture, with the role's name in its tooltip and for a screen reader.
const Icon = findComponentByCodeLazy("enableTooltip:", "enableHeight:");
const unicode = findByPropsLazy("sanitizeEmojiName", "getURL");

// The pictures of an open community, for its rows.
const open = new WeakMap<ViewIds, Pictures>();
export const offerRoleIcons = (ids: ViewIds, pictures: Pictures) => { open.set(ids, pictures); };

// As in Discord, that of the highest role that has one. The roles come highest first.
export const iconRole = (member?: Member) => member?.roles?.find(role => role.icon || role.emoji);

// Always the same answer. React draws for ever if it changes from one read to the next.
const none = { state: "waiting" } as const;
const nothing = { use: () => () => {}, read: () => none } as unknown as Pictures;

export function useRoleIcon(role: Role | undefined, pictures: Pictures = nothing, onScreen = true) {
    const shown = useExpressionPicture(role?.icon ? pictures : nothing, { role: role?.id ?? "", hash: role?.icon ?? "" }, onScreen);
    const src = shown.state === "ready" ? shown.src : role?.emoji ? unicode.getURL(role.emoji) as string : undefined;
    const name = role?.name;
    return useMemo(() => src ? { src, name, size: 20 } : undefined, [src, name]);
}

export const useMemberIcon = (ids: ViewIds, member?: Member, onScreen = true) => useRoleIcon(iconRole(member), open.get(ids), onScreen);

export function RoleIcon({ role, pictures, className }: { role: Role; pictures?: Pictures; className?: string; }) {
    const icon = useRoleIcon(role, pictures);
    return icon ? <ErrorBoundary noop><Icon {...icon} className={className} /></ErrorBoundary> : null;
}

export function MemberIcon({ ids, member }: { ids: ViewIds; member: Member; }) {
    const role = iconRole(member);
    return role ? <RoleIcon role={role} pictures={open.get(ids)} className="ic-role-icon" /> : null;
}
