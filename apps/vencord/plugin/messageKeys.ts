export const activePinSelector = '.ic-rail-icon[aria-selected="true"]';

type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "repeat" | "isComposing">;

// Only a focused message row owns the destructive shortcut. Its descendants
// include the quoted author, which refers to a different message.
export function quickDelete(key: Key, target: Pick<Element, "matches">, editing: boolean) {
    return !editing && key.key === "Delete" && key.shiftKey && !key.repeat && !key.isComposing &&
        !key.altKey && !key.ctrlKey && !key.metaKey &&
        target.matches('[role="article"]:focus');
}

const letters: Record<string, "edit" | "reply" | "remove"> = { e: "edit", r: "reply", Backspace: "remove" };

// Discord's own keys for a focused message, without any modifier. Its handler
// is off in these rows, because it would act on a message that it does not have.
export function messageAction(key: Key, target: Pick<Element, "matches">, editing: boolean) {
    if (editing || key.shiftKey || key.repeat || key.isComposing || key.altKey || key.ctrlKey || key.metaKey ||
        !target.matches('[role="article"]:focus')) return;
    // Caps Lock changes the letter but not the key.
    return letters[key.key.length === 1 ? key.key.toLowerCase() : key.key];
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

type EscapeStep = { kind: "edit" | "reply" | "search" | "pins"; run: () => void; };
const escapeSteps: EscapeStep[] = [];

// Work that Escape must finish before it may leave the community. Focus can be
// anywhere in the community, so the control's own key handler is not enough.
export function escapeFirst(kind: EscapeStep["kind"], run: () => void) {
    const step = { kind, run };
    escapeSteps.push(step);
    return () => { escapeSteps.splice(escapeSteps.indexOf(step), 1); };
}

function consume(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
}

// The key that closed the community can still be down. Discord would apply its
// repeats to the restored conversation, for example by marking it read.
function swallowHeldEscape(window: Window) {
    const release = () => {
        window.removeEventListener("keydown", keydown, true);
        window.removeEventListener("keyup", keyup, true);
        window.removeEventListener("blur", release);
    };
    const keydown = (e: KeyboardEvent) => {
        if (!e.repeat) release();
        else if (e.key === "Escape") consume(e);
    };
    const keyup = (e: KeyboardEvent) => { if (e.key === "Escape") release(); };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", release);
}

// Enter and Space can move focus while they are down, for example from a channel
// into its message box. Their repeats belong to the control that was pressed:
// anywhere else they would send a saved draft or confirm a new dialog. E and R
// move it from a message into a text field, which they would fill with letters.
const moving = new Set(["Enter", " ", "e", "E", "r", "R"]);

export function guardHeldKeys(window: Window) {
    const { document } = window;
    // The key that opened the community may still be down.
    let pressed: EventTarget | null = document.activeElement;
    const keydown = (e: KeyboardEvent) => {
        // An input method reports its first Space as "Process" and the repeats as spaces.
        // Never do the same for Enter: the one that confirms a word must not go on to send.
        if (!e.repeat && (moving.has(e.key) || e.code === "Space")) pressed = e.target;
        else if (moving.has(e.key) && e.target !== pressed) consume(e);
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
}

// Discord cancels Page Up and Page Down everywhere and scrolls its own chat instead.
// Do that for the messages, threads or replies of the community, also from its message box.
export function scrollPage(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "preventDefault" | "stopPropagation"> &
    { target: EventTarget | null; currentTarget: Pick<Element, "contains" | "querySelector">; }) {
    if (e.key !== "PageUp" && e.key !== "PageDown" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const target = e.target as Element;
    // A popout is a child of the community for React, but not on the page. A list of choices has its own pages.
    if (!e.currentTarget.contains(target) || target.matches("select")) return;
    const scroller = e.currentTarget.querySelector(".ic-scroller");
    if (!scroller) return;
    e.preventDefault();
    e.stopPropagation();
    scroller.scrollBy({ top: scroller.clientHeight * (e.key === "PageUp" ? -0.9 : 0.9) });
}

export const popups = '[role="dialog"],[role="alertdialog"],[role="menu"]';

const dialogs = '[aria-modal="true"]';

// Installs the Escape shortcut while a community is open and returns its cleanup.
export function workspaceEscape(page: HTMLElement, sidebar: HTMLElement, rail: Element, onClose: () => void) {
    const { ownerDocument: document } = page;
    const activePin = () => rail.querySelector<HTMLElement>(activePinSelector);
    const surface = (path: EventTarget[]) => [page, sidebar, activePin()].find(slot => slot && path.includes(slot));
    // Clicking a channel can leave focus on body. That focus belongs to whichever
    // side the user last touched. Opening a community counts as touching it.
    let touched = true;
    let popup = false;
    let dialogEscape = -Infinity;
    const touch = (e: Event) => {
        const path = e.composedPath();
        // A menu or dialog returns the user to the side that opened it.
        if (!path.some(node => (node as Partial<Element>).matches?.(popups))) touched = !!surface(path);
    };
    // A popup can close before its Escape finishes bubbling, so look first.
    const before = (e: KeyboardEvent) => {
        popup = !!document.querySelector(popups);
        if (e.key === "Escape" && document.querySelector(dialogs)) dialogEscape = e.timeStamp;
        if (!popup && !e.repeat && (e.key === "Tab" || e.key === "Enter")) dialogEscape = -Infinity;
    };
    const escape = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
        const path = e.composedPath();
        const slot = surface(path);
        const focus = document.activeElement;
        // Both the event and the current focus must still belong to the same
        // Intercord surface.
        if (slot ? !slot.contains(focus) : !touched || focus !== document.body || path[0] !== focus) return;
        if (popup || document.querySelector(popups)) return;
        // Several quick presses are meant for the dialog that the first one closed.
        if (e.timeStamp - dialogEscape < 1000) {
            dialogEscape = e.timeStamp;
            return consume(e);
        }
        // Holding Escape after clearing a search must not also discard the workspace.
        if (e.repeat) return consume(e);
        // An open edit goes first, so an unsaved text never closes with the community.
        const step = escapeSteps.findLast(({ kind }) => kind === "edit") ?? escapeSteps.at(-1);
        if (step) {
            consume(e);
            return step.run();
        }
        if (page.querySelector('.ic-composer[aria-busy="true"]')) return;
        // Discord would also apply this key to the conversation being restored. It
        // would also decline an incoming call. Leaving the community first is
        // intended: the call keeps ringing, and the next Escape declines it.
        consume(e);
        swallowHeldEscape(document.defaultView!);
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
