import { findByCodeLazy, findComponentByCodeLazy } from "@webpack";
import { AccessibilityStore, useCallback, useLayoutEffect, useMemo, useStateFromStores } from "@webpack/common";
import type { ComponentType, KeyboardEvent, ReactNode, RefObject } from "react";

import { createKeyMemory } from "./rowFocus";

export interface RowNavigator {
    id: string;
    setFocus: (item: string | null) => void;
    containerProps: { tabIndex: number; ref: { current: HTMLElement | null; }; onKeyDown: (event: KeyboardEvent) => void; };
}

export interface ListItem { role: string; tabIndex: number; onFocus: () => void; }

interface Edges {
    scrollToTop(options: { callback: () => void; }): void;
    scrollToBottom(options: { callback: () => void; }): void;
}

const useListNavigator = findByCodeLazy("focusLastVisibleItem()", "focusedItemId()");
const Provider: ComponentType<{ navigator: unknown; children: ReactNode; }> =
    findComponentByCodeLazy(".Provider,{value:", "containerProps:{onKeyDown:", ".useMemo(");

// Discord's item hook. Without a provider of our own above it, an item joins
// Discord's server rail, which answers none of our keys.
export const useListItem: (id: string) => ListItem = findByCodeLazy('role:"listitem"', ".useContext(", ".useLayoutEffect(", ".useState(-1)");

// One of our icons in Discord's rail. If Discord changes the hook, the lookup
// throws before it uses any state, and the icon is a plain button.
export function useRailItem(id: string): Partial<ListItem> {
    try {
        return useListItem(id);
    } catch {
        return {};
    }
}

// Discord's own arrow, Home and End handling: one Tab stop per list, at the row
// used last. Like Discord's lists, it only runs while the keyboard is in use.
export function useRowNavigator({ id, scroller, defaultFocused, onNavigateNextAtEnd }: {
    id: string; scroller?: RefObject<Partial<Edges> | null>; defaultFocused?: string; onNavigateNextAtEnd?: () => void;
}): RowNavigator {
    const isEnabled = useStateFromStores([AccessibilityStore], () => AccessibilityStore.keyboardModeEnabled);
    const scroll = useCallback((edge: keyof Edges) => new Promise<void>(resolve => {
        const list = scroller?.current;
        if (!list?.[edge]) return resolve();
        list[edge]({ callback: () => requestAnimationFrame(() => resolve()) });
    }), [scroller]);
    return useListNavigator({
        id, isEnabled, defaultFocused, onNavigateNextAtEnd,
        scrollToStart: useCallback(() => scroll("scrollToTop"), [scroll]),
        scrollToEnd: useCallback(() => scroll("scrollToBottom"), [scroll])
    });
}

// Moves to a neighbor when the focused row is gone. keys lists the rows in order,
// as their attribute names them.
export function useKeptFocus({ containerProps: { ref } }: RowNavigator, attribute: string, keys: string[]) {
    const memory = useMemo(() => createKeyMemory(attribute), [attribute]);
    useLayoutEffect(() => {
        const list = ref.current;
        memory.restore(list, keys);
        // The virtualizer can drop its row one frame later.
        const frame = requestAnimationFrame(() => memory.restore(list, keys, true));
        const stop = memory.watch(list, keys);
        return () => {
            cancelAnimationFrame(frame);
            stop();
        };
    });
}

export function RowNavigatorProvider({ navigator, children }: { navigator: RowNavigator; children: ReactNode; }) {
    // Discord adds aria-orientation, which a list may not have.
    const value = useMemo(() => ({ ...navigator, orientation: undefined }), [navigator]);
    return <Provider navigator={value}>{children}</Provider>;
}

// Discord's hook binds to its list once, when it mounts. A list that appears
// after loading needs the hook in a component that appears with it.
export function RowList({ id, label, className, listRef, onNavigateNextAtEnd, children }: {
    id: string; label: string; className: string; listRef?: { current: HTMLOListElement | null; };
    onNavigateNextAtEnd?: () => void; children: ReactNode[];
}) {
    const navigator = useRowNavigator({ id, onNavigateNextAtEnd });
    const { tabIndex, onKeyDown, ref } = navigator.containerProps;
    return <RowNavigatorProvider navigator={navigator}>
        <ol className={className} aria-label={label} tabIndex={children.length ? tabIndex : undefined} onKeyDown={onKeyDown}
            ref={node => {
                ref.current = node;
                if (listRef) listRef.current = node;
            }}>{children}</ol>
    </RowNavigatorProvider>;
}
