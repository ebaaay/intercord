import { Menu, useEffect, useState } from "@webpack/common";

import { openModeration } from "./ModerationDialog";
import { type ModerationKind, moderationKinds, moderationRefusal } from "./moderationRules";
import type { SettingsSource } from "./SettingsScreen";
import type { ViewIds } from "./viewIds";

// The menus open outside the community's view, so they find it here by its IDs.
const sources = new WeakMap<ViewIds, SettingsSource>();

export function offerModeration(ids: ViewIds, source: SettingsSource) {
    sources.set(ids, source);
    return () => { if (sources.get(ids) === source) sources.delete(ids); };
}

interface Target { id: string; name: string; }

function offered(source: SettingsSource | undefined, target: string) {
    if (!source || source.ended()) return [];
    return moderationKinds.filter(kind => !moderationRefusal(source.current(), source.session.memberId, target, kind));
}

export function canModerate(ids: ViewIds, target: string) {
    return offered(sources.get(ids), target).some(kind => kind !== "endTimeout");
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

const labels: Record<ModerationKind, string> = { timeout: "Time out", endTimeout: "Remove timeout from", kick: "Kick", ban: "Ban" };

// A hook, because Discord's menu accepts only its own items as children.
export function useModerationItems(ids: ViewIds, target: Target | undefined) {
    const source = sources.get(ids);
    const kinds = target ? offered(source, target.id) : [];
    const timedOut = useTimedOut(source, target?.id ?? "", kinds.includes("endTimeout"));
    if (!source || !target) return null;
    const items = kinds.filter(kind => kind !== "endTimeout" || timedOut).map(kind => {
        const label = kind === "timeout" && timedOut ? "Change timeout of" : labels[kind];
        return <Menu.MenuItem key={kind} id={"ic-" + kind} label={`${label} ${target.name}`} color={kind === "endTimeout" ? undefined : "danger"}
            action={() => openModeration(source, target, kind)} />;
    });
    return items.length ? <Menu.MenuGroup key="moderation">{items}</Menu.MenuGroup> : null;
}
