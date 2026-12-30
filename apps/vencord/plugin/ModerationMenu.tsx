import { Menu, useEffect, useState } from "@webpack/common";

import { discordText } from "./discordText";
import { openModeration } from "./ModerationDialog";
import { type ModerationKind, moderationKinds, moderationRefusal } from "./moderationRules";
import { useRoleItems } from "./RoleMembers";
import type { SettingsSource } from "./SettingsScreen";
import type { ViewIds } from "./viewIds";

// The menus open outside the community's view, so they find it here by its IDs.
const sources = new WeakMap<ViewIds, SettingsSource>();

export function offerModeration(ids: ViewIds, source: SettingsSource) {
    sources.set(ids, source);
    return () => { if (sources.get(ids) === source) sources.delete(ids); };
}

interface Target { id: string; name: string; }

// Where a menu was opened.
export interface MenuOrigin {
    // Closes a popout. Behind the dialog it would take the first Escape.
    close?: () => void;
    // Returns to the row once the dialog has closed.
    restoreFocus?: () => void;
}

function offered(source: SettingsSource | undefined, target: string) {
    if (!source || source.ended()) return [];
    return moderationKinds.filter(kind => !moderationRefusal(source.current(), source.session.memberId, target, kind));
}

// Whether a timeout is running, asked when the menu opens. Until the answer is
// there, and without one, the menu offers a new timeout only.
function useTimedOut(source: SettingsSource | undefined, target: string, asks: boolean) {
    const [timedOut, setTimedOut] = useState(false);
    useEffect(() => {
        if (!source || !asks) return;
        let stopped = false;
        source.session.timeouts().then(state => {
            if (!stopped) setTimedOut(!!state?.timeouts.some(entry => entry.member === target));
        }, () => {});
        return () => { stopped = true; };
    }, [source, target, asks]);
    return timedOut;
}

// Whether the menu will have anything to offer. An administrator's timeout can
// be ended but not started, so that alone needs a running one.
export function useCanModerate(ids: ViewIds, target: string) {
    const source = sources.get(ids);
    const kinds = offered(source, target);
    const onlyEnds = kinds.length === 1 && kinds[0] === "endTimeout";
    const timedOut = useTimedOut(source, target, onlyEnds);
    return onlyEnds ? timedOut : kinds.length > 0;
}

const labels: Record<ModerationKind, [hash: string, english: string]> = {
    timeout: ["OhsOy0", "Timeout"], endTimeout: ["csKeta", "Remove timeout from"], kick: ["9l/iTS", "Kick"], ban: ["WnpUBi", "Ban"]
};

// A hook, because Discord's menu accepts only its own items as children.
export function useModerationItems(ids: ViewIds, target: Target | undefined, from: MenuOrigin = {}) {
    const source = sources.get(ids);
    const kinds = target ? offered(source, target.id) : [];
    const timedOut = useTimedOut(source, target?.id ?? "", kinds.includes("endTimeout"));
    if (!source || !target) return null;
    const items = kinds.filter(kind => kind !== "endTimeout" || timedOut).map(kind => {
        const [hash, english] = labels[kind];
        // Discord cannot change a running timeout, so it has no words for that.
        const label = kind === "timeout" && timedOut ? `Change timeout of ${target.name}`
            : discordText(hash, `${english} ${target.name}`, { user: target.name });
        return <Menu.MenuItem key={kind} id={"ic-" + kind} label={label} color={kind === "endTimeout" ? undefined : "danger"}
            action={() => {
                from.close?.();
                openModeration(source, target, kind, { restoreFocus: from.restoreFocus });
            }} />;
    });
    return items.length ? <Menu.MenuGroup key="moderation">{items}</Menu.MenuGroup> : null;
}

export function useMemberRoleItems(ids: ViewIds, member: string) {
    return useRoleItems(sources.get(ids), member);
}
