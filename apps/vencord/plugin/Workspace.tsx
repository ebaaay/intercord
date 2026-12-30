import { React, ReactDOM, useLayoutEffect, useState } from "@webpack/common";
import type { HTMLAttributes, MouseEvent, ReactNode } from "react";

import { Community } from "./Community";
import { Membership, type MemberVisit } from "./Membership";
import { activePinSelector, workspaceEscape } from "./messageKeys";
import { PageTitle } from "./PageTitle";
import { SidebarLoader } from "./SidebarLoader";
import type { useReadState } from "./readState";
import type { Pin } from "./rail";
import type { MembershipObservation } from "./desktopMembership";

type Slot = "sidebar" | "page";
type SlotProps = HTMLAttributes<HTMLDivElement> & { intercordSlot: Slot; };

// Both application slots switch together. Discord owns their grid, resize handle,
// account panel, window controls and the route to restore on exit.
let selected = false;
let pendingBackFocus: AbortController | undefined;
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

export function DiscordSlot({ intercordSlot, children, ...props }: SlotProps) {
    const active = React.useSyncExternalStore(subscribe, () => selected);
    return <div {...props} data-ic-slot={intercordSlot}>{active ? null : children}</div>;
}

// The signed-in visit of each open community, by address. The server menu and the
// invite dialogs open outside the view that owns the visit.
export const memberVisits = new Map<string, MemberVisit>();

function OpenVisit({ address, session, children }: { address: string; session?: MemberVisit; children: ReactNode; }) {
    useLayoutEffect(() => {
        if (!session) return;
        memberVisits.set(address, session);
        return () => { if (memberVisits.get(address) === session) memberVisits.delete(address); };
    }, [address, session]);
    return children;
}

interface Props {
    reads: Map<string, ReturnType<typeof useReadState>>;
    pin: Pin;
    accountId: string;
    onClose: () => void;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
    onJoined?: (host: Omit<Extract<MembershipObservation, { state: "ready"; }>, "state">) => void;
    onLeft?: (host: Omit<Extract<MembershipObservation, { state: "ready"; }>, "state">) => void;
}

export function Workspace({ reads, pin, accountId, onClose, onMenu, onInvite, onJoined, onLeft }: Props) {
    const [slots, mount] = useState<{ sidebar: HTMLElement; page: HTMLElement; title?: Element | null; }>();
    useLayoutEffect(() => {
        pendingBackFocus?.abort();
        const sidebar = document.querySelector<HTMLElement>('[data-ic-slot="sidebar"]');
        const page = document.querySelector<HTMLElement>('[data-ic-slot="page"]');
        const rail = sidebar?.parentElement?.querySelector("nav");
        if (!sidebar || !page || !rail) return onClose();
        selected = true;
        listeners.forEach(fn => fn());
        mount({ sidebar, page, title: page.parentElement?.previousElementSibling?.querySelector('[class^="title_"]') });
        const navigate = (e: Event) => {
            if (e.target instanceof Element && !e.target.closest(".ic-rail-item")) onClose();
        };
        const stopEscape = workspaceEscape(page, sidebar, rail, onClose);
        const navigation = window.navigation;
        let backKey: string | undefined;
        const trackTraversal = (event: NavigateEvent) => {
            const current = navigation?.currentEntry;
            const { destination } = event;
            backKey = event.navigationType === "traverse" && destination.sameDocument && destination.index >= 0 &&
                current && destination.index < current.index ? destination.key : undefined;
        };
        const closeOnHistory = () => {
            const expected = backKey;
            backKey = undefined;
            const entry = navigation?.currentEntry;
            // A popstate alone does not distinguish Back from Forward.
            if (!navigation || !entry || entry.key !== expected || document.hidden) return onClose();
            const previous = document.activeElement;
            if (!previous || !(page.contains(previous) || sidebar.contains(previous))) return onClose();
            const opener = rail.querySelector<HTMLButtonElement>(activePinSelector);
            const label = opener?.getAttribute("aria-label");
            if (!opener || !label) return onClose();

            const href = window.location.href;
            const state = window.history.state;
            const restore = new AbortController();
            pendingBackFocus = restore;
            const cancel = () => restore.abort();
            const { signal } = restore;
            const frame = window.requestAnimationFrame(() => {
                if (signal.aborted) return;
                cancel();
                if (selected || document.hidden || previous.isConnected || document.activeElement !== document.body ||
                    navigation.currentEntry !== entry || window.location.href !== href || window.history.state !== state ||
                    !opener.isConnected || !rail.contains(opener) || opener.getAttribute("aria-label") !== label ||
                    opener.matches(":disabled") || opener.closest('[hidden],[inert],[aria-hidden="true"]') ||
                    !opener.getClientRects().length || window.getComputedStyle(opener).visibility !== "visible") return;
                opener.focus({ preventScroll: true });
            });
            signal.addEventListener("abort", () => {
                window.cancelAnimationFrame(frame);
                if (pendingBackFocus === restore) pendingBackFocus = undefined;
            }, { once: true });
            // Yield even if native or user focus later disappears before the frame.
            document.addEventListener("focusin", event => {
                if (event.target && event.target !== previous && event.target !== document.body) cancel();
            }, { capture: true, signal });
            document.addEventListener("visibilitychange", cancel, { signal });
            navigation.addEventListener("navigate", cancel, { signal });
            onClose();
        };
        navigation?.addEventListener("navigate", trackTraversal);
        rail.addEventListener("click", navigate, true);
        window.addEventListener("popstate", closeOnHistory);
        return () => {
            selected = false;
            listeners.forEach(fn => fn());
            rail.removeEventListener("click", navigate, true);
            navigation?.removeEventListener("navigate", trackTraversal);
            window.removeEventListener("popstate", closeOnHistory);
            stopEscape();
        };
    }, [onClose]);

    if (!slots) return null;
    return <>
        {/* Until the community has told its own name, which Community.tsx puts in front. */}
        <PageTitle location={pin.name} />
        {ReactDOM.createPortal(<SidebarLoader page={slots.page}><Membership key={accountId + ":" + pin.address} accountId={accountId} address={pin.address} onClose={onClose} onJoined={onJoined} onLeft={onLeft}>
            {session => <OpenVisit address={pin.address} session={session}><Community reads={reads} address={pin.address} accountId={accountId} sidebar={slots.sidebar}
                session={session} onMenu={onMenu} onInvite={onInvite} /></OpenVisit>}
        </Membership></SidebarLoader>, slots.page)}
        {slots.title && ReactDOM.createPortal(<span className="ic-window-title" aria-hidden="true">{pin.name} · Intercord</span>, slots.title)}
    </>;
}
