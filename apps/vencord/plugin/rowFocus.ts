import { popups } from "./messageKeys";

const article = '[role="article"]';
const controls = 'button,[role="button"],a[href]';

export function focusComposer(from: Element | null | undefined) {
    const editor = from?.closest(".ic-community")?.querySelector<HTMLElement>(
        ".ic-composer [contenteditable=true],.ic-composer textarea,.ic-forum-composer textarea");
    editor?.focus();
    return !!editor;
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
export function limitTabStops(list: HTMLElement) {
    const rows = Array.from(list.children);
    const active = list.ownerDocument.activeElement;
    const current = rows.find(row => row.contains(active)) ??
        rows.find(row => row.querySelector(article + '[tabindex="0"]'));
    for (const row of rows) for (const control of row.querySelectorAll<HTMLElement>(controls))
        control.tabIndex = row === current ? 0 : -1;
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
        // A dialog holds focus until its closing animation ends.
        afterDialog(list: HTMLElement | null) {
            let frames = 120;
            const wait = () => {
                if (list?.ownerDocument.querySelector(popups) && frames-- > 0) requestAnimationFrame(wait);
                else this.restore(list, true);
            };
            requestAnimationFrame(wait);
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
