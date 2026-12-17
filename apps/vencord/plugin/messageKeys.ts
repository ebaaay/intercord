type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "repeat" | "isComposing">;

// Only a focused message row owns the destructive shortcut. Its descendants
// include the quoted author, which refers to a different message.
export function quickDelete(key: Key, target: Pick<Element, "matches">, editing: boolean) {
    return !editing && key.key === "Delete" && key.shiftKey && !key.repeat && !key.isComposing &&
        !key.altKey && !key.ctrlKey && !key.metaKey &&
        target.matches('[role="article"]:focus');
}

type TextKeyEvent = Pick<KeyboardEvent, "key" | "preventDefault"> & {
    nativeEvent: Pick<KeyboardEvent, "isComposing">;
};

type SubmitKeyEvent = TextKeyEvent & Pick<KeyboardEvent, "shiftKey" | "repeat">;

export function handleSubmitKey(e: SubmitKeyEvent, submit: () => void) {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    // A failed write can re-enable the editor before Enter is released.
    if (!e.repeat) submit();
}

type SearchKeyEvent = TextKeyEvent & Pick<KeyboardEvent, "stopPropagation">;

export function handleSearchKey(e: SearchKeyEvent, filter: string, setFilter: (value: string) => void) {
    if (e.key !== "Escape") e.stopPropagation();
    else if (filter && !e.nativeEvent.isComposing) {
        e.preventDefault();
        setFilter("");
    }
}

export function workspaceEscape(page: HTMLElement, sidebar: HTMLElement, rail: Element, onClose: () => void) {
    return (e: KeyboardEvent) => {
        // Holding Escape after clearing a search must not also discard the workspace.
        if (e.key !== "Escape" || e.repeat || e.isComposing || e.defaultPrevented) return;
        // This listener is on window. Both the event and the current focus must
        // still belong to the same Intercord surface.
        const pin = rail.querySelector<HTMLElement>('.ic-rail-icon[aria-pressed="true"]');
        const path = e.composedPath();
        const focus = page.ownerDocument.activeElement;
        if (![page, sidebar, pin].some(slot => slot && path.includes(slot) && slot.contains(focus))) return;
        if (page.querySelector('.ic-composer[aria-busy="true"]') ||
            page.ownerDocument.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')) return;
        onClose();
        pin?.focus();
    };
}
