import { React, ReactDOM, useLayoutEffect, useState } from "@webpack/common";
import type { HTMLAttributes, MouseEvent } from "react";

import { Community } from "./Community";
import type { useReadState } from "./readState";
import type { Pin } from "./rail";

type Slot = "sidebar" | "page";
type SlotProps = HTMLAttributes<HTMLDivElement> & { intercordSlot: Slot; };

// Both application slots switch together. Discord owns their grid, resize handle,
// account panel, window controls and the route to restore on exit.
let selected = false;
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

export function DiscordSlot({ intercordSlot, children, ...props }: SlotProps) {
    const active = React.useSyncExternalStore(subscribe, () => selected);
    return <div {...props} data-ic-slot={intercordSlot}>{active ? null : children}</div>;
}

interface Props {
    reads: Map<string, ReturnType<typeof useReadState>>;
    pin: Pin;
    accountId: string;
    onClose: () => void;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
}

export function Workspace({ reads, pin, accountId, onClose, onMenu, onInvite }: Props) {
    const [slots, mount] = useState<{ sidebar: HTMLElement; page: HTMLElement; title?: Element | null; }>();
    useLayoutEffect(() => {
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
        const escape = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented &&
                !page.querySelector('.ic-composer[aria-busy="true"]') && !document.querySelector('[role="dialog"],[role="menu"]')) {
                onClose();
                rail.querySelector<HTMLElement>('.ic-rail-icon[aria-pressed="true"]')?.focus();
            }
        };
        rail.addEventListener("click", navigate, true);
        window.addEventListener("popstate", onClose);
        window.addEventListener("keydown", escape);
        return () => {
            selected = false;
            listeners.forEach(fn => fn());
            rail.removeEventListener("click", navigate, true);
            window.removeEventListener("popstate", onClose);
            window.removeEventListener("keydown", escape);
        };
    }, [onClose]);

    if (!slots) return null;
    return <>
        {ReactDOM.createPortal(<Community reads={reads} address={pin.address} accountId={accountId} sidebar={slots.sidebar}
            onMenu={onMenu} onInvite={onInvite} />, slots.page)}
        {slots.title && ReactDOM.createPortal(<span className="ic-window-title">{pin.name} · Intercord</span>, slots.title)}
    </>;
}
