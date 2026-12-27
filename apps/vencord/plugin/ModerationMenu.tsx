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

const labels: Record<ModerationKind, string> = { timeout: "Time out", endTimeout: "Remove timeout from", kick: "Kick", ban: "Ban" };

// A hook, because Discord's menu accepts only its own items as children.
export function useModerationItems(ids: ViewIds, target: Target | undefined, from: MenuOrigin = {}) {
    const source = sources.get(ids);
    const kinds = target ? offered(source, target.id) : [];
    const timedOut = useTimedOut(source, target?.id ?? "", kinds.includes("endTimeout"));
    if (!source || !target) return null;
    const items = kinds.filter(kind => kind !== "endTimeout" || timedOut).map(kind => {
        const label = kind === "timeout" && timedOut ? "Change timeout of" : labels[kind];
        return <Menu.MenuItem key={kind} id={"ic-" + kind} label={`${label} ${target.name}`} color={kind === "endTimeout" ? undefined : "danger"}
            action={() => {
                from.close?.();
                openModeration(source, target, kind, { restoreFocus: from.restoreFocus });
            }} />;
    });
    return items.length ? <Menu.MenuGroup key="moderation">{items}</Menu.MenuGroup> : null;
}
