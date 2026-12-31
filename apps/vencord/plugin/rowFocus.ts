import { popups } from "./messageKeys";

const article = '[role="article"]';
// A group of radio buttons has one stop. Its arrow keys reach the others.
const controls = 'button,[role="button"],[role="checkbox"],[role="radio"][data-stop],a[href]';

export function focusComposer(from: Element | null | undefined) {
    const editor = from?.closest(".ic-community")?.querySelector<HTMLElement>(
        ".ic-composer [contenteditable=true],.ic-composer textarea,.ic-forum-composer textarea");
    editor?.focus();
    return !!editor;
}

// A view's message box, else its heading, else the note that replaced it.
export function focusView(page: HTMLElement | null) {
    if (!page || focusComposer(page)) return;
    const title = page.querySelector<HTMLElement>(".ic-channel-title bdi");
    if (title) return focusHeading(title);
    const note = page.querySelector<HTMLElement>(".ic-loading");
    if (note) note.tabIndex = -1;
    note?.focus();
}

// The heading of a view that has nothing to type in. It never becomes a Tab stop.
export function focusHeading(title: HTMLElement | null | undefined) {
    const heading = title?.closest<HTMLElement>('h1,h2,h3,h4,h5,h6,[role="heading"]');
    if (!heading) return;
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
}

// Discord makes every author name and quote a Tab stop. Keep only those of the
// current row, so that Tab leaves the list instead of crossing its whole history.
export function limitTabStops(list: HTMLElement, keep = true) {
    const rows = Array.from(list.children);
    const active = list.ownerDocument.activeElement;
    const current = !keep ? undefined : rows.find(row => row.contains(active)) ??
        rows.find(row => row.querySelector(article + '[tabindex="0"]'));
    for (const row of rows) for (const control of row.querySelectorAll<HTMLElement>(controls))
        control.tabIndex = row === current ? 0 : -1;
}

// A dialog holds focus until its closing animation ends.
export function whenPopupsClosed(document: Document, then: () => void) {
    let frames = 120;
    const wait = () => {
        if (document.querySelector(popups) && frames-- > 0) requestAnimationFrame(wait);
        else then();
    };
    requestAnimationFrame(wait);
}

// Returns to a row after a dialog that was opened from its menu or popout. Those
// are gone by then, so the browser would leave focus on the page.
export function returnToRow(row: HTMLElement | null) {
    if (row) whenPopupsClosed(row.ownerDocument, () => {
        const { activeElement, body } = row.ownerDocument;
        if (row.isConnected && (!activeElement || activeElement === body)) row.focus({ preventScroll: true });
    });
}

// Remembers the row in use. When its message is deleted, or a dialog opened
// from it closes, the browser would otherwise drop focus on the page.
export function createRowMemory() {
    let last: { id: string; index: number; } | undefined;
    return {
        used: () => !!last,
        focused(list: HTMLElement, target: Element) {
            const index = Array.from(list.children).findIndex(row => row.contains(target));
            if (index >= 0) last = { id: list.children[index].id, index };
        },
        left(list: HTMLElement, next: Element | null) {
            // Focus moves to null when the row itself is removed.
            if (next && !list.contains(next) && !next.closest(popups)) last = undefined;
        },
        afterDialog(list: HTMLElement | null) {
            if (list) whenPopupsClosed(list.ownerDocument, () => this.restore(list, true));
        },
        // A closed dialog may return to a row that is still there. Otherwise only a
        // removed row counts: a click on empty space also leaves focus on the page.
        restore(list: HTMLElement | null, closedDialog = false) {
            if (!list?.isConnected || !last) return;
            const { activeElement, body } = list.ownerDocument;
            if (activeElement && activeElement !== body) return;
            const rows = Array.from(list.children);
            const same = rows.find(({ id }) => id === last!.id);
            if (same && !closedDialog) return;
            const row = (same ?? rows[Math.min(last.index, rows.length - 1)])?.querySelector<HTMLElement>(article);
            if (row) row.focus({ preventScroll: true });
            else focusComposer(list);
        }
    };
}

// The same for a list of channels or members, whose rows come and go with
// permissions. Rows are known by key, because scrolling also removes them.
export function createKeyMemory(attribute: string) {
    let last: { key: string; index: number; } | undefined;
    const row = (target: EventTarget | null) => (target as Element | null)?.closest?.(`[${attribute}]`)?.getAttribute(attribute);
    return {
        // Returns the cleanup of its listeners.
        watch(list: HTMLElement | null, keys: string[]) {
            const focused = (event: FocusEvent) => {
                const key = row(event.target);
                const index = key ? keys.indexOf(key) : -1;
                last = key && index >= 0 ? { key, index } : undefined;
            };
            const left = (event: FocusEvent) => {
                const next = event.relatedTarget as Element | null;
                if (next && !list!.contains(next) && !next.closest(popups)) last = undefined;
            };
            list?.addEventListener("focusin", focused);
            list?.addEventListener("focusout", left);
            return () => {
                list?.removeEventListener("focusin", focused);
                list?.removeEventListener("focusout", left);
            };
        },
        // final: this is the last try, so a later loss of focus is not ours to repair.
        restore(list: HTMLElement | null, keys: string[], final = false) {
            if (!list?.isConnected || !last || keys.includes(last.key)) return;
            const { activeElement, body } = list.ownerDocument;
            if (activeElement && activeElement !== body && activeElement !== list) return;
            const key = keys[Math.min(last.index, keys.length - 1)];
            const next = key !== undefined && Array.from(list.querySelectorAll<HTMLElement>(`[${attribute}]`)).find(item => row(item) === key);
            if (next || final) last = undefined;
            if (!next) return;
            last = { key, index: keys.indexOf(key) };
            next.focus();
        }
    };
}
