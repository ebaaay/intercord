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

const popups = '[role="dialog"],[role="alertdialog"],[role="menu"]';

// Installs the Escape shortcut while a community is open and returns its cleanup.
export function workspaceEscape(page: HTMLElement, sidebar: HTMLElement, rail: Element, onClose: () => void) {
    const { ownerDocument: document } = page;
    const activePin = () => rail.querySelector<HTMLElement>('.ic-rail-icon[aria-pressed="true"]');
    const surface = (path: EventTarget[]) => [page, sidebar, activePin()].find(slot => slot && path.includes(slot));
    // Clicking a channel can leave focus on body. That focus belongs to whichever
    // side the user last touched. Opening a community counts as touching it.
    let touched = true;
    let popup = false;
    const touch = (e: Event) => {
        const path = e.composedPath();
        // A menu or dialog returns the user to the side that opened it.
        if (!path.some(node => (node as Partial<Element>).matches?.(popups))) touched = !!surface(path);
    };
    // A popup can close before its Escape finishes bubbling, so look first.
    const before = () => { popup = !!document.querySelector(popups); };
    const escape = (e: KeyboardEvent) => {
        // Holding Escape after clearing a search must not also discard the workspace.
        if (e.key !== "Escape" || e.repeat || e.isComposing || e.defaultPrevented) return;
        const path = e.composedPath();
        const slot = surface(path);
        const focus = document.activeElement;
        // Both the event and the current focus must still belong to the same
        // Intercord surface.
        if (slot ? !slot.contains(focus) : !touched || focus !== document.body || path[0] !== focus) return;
        if (popup || document.querySelector(popups) || page.querySelector('.ic-composer[aria-busy="true"]')) return;
        // Discord would also apply this key to the conversation being restored.
        e.preventDefault();
        e.stopPropagation();
        const pin = activePin();
        onClose();
        pin?.focus();
    };
    // Discord's own shortcut on window cancels every Escape. Listen on document,
    // after the page's controls and before that shortcut.
    document.addEventListener("keydown", before, true);
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", touch, true);
    document.addEventListener("focusin", touch, true);
    return () => {
        document.removeEventListener("keydown", before, true);
        document.removeEventListener("keydown", escape);
        document.removeEventListener("pointerdown", touch, true);
        document.removeEventListener("focusin", touch, true);
    };
}
