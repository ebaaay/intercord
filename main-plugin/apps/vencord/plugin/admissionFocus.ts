type Owner = {
    accountId: string;
    address: string;
    visit: string;
    origin: string;
    id: string;
};

type Selection = { id: string; discordId?: string; };

export interface AdmissionFocus {
    expectChannel(owner: Owner, channel: Selection | undefined): void;
    restore(owner: Owner, channel: Selection, title: HTMLElement | null): void;
    cancel(): void;
}

export function captureAdmissionFocus(region: HTMLElement, owner: Owner) {
    const page = region.ownerDocument;
    if (!region.contains(page.activeElement)) return;

    let prompt: HTMLElement | null = region;
    let approved = false;
    let retired = false;
    let departed: Element | null = null;
    let selected: Selection | undefined;

    function cancel() {
        if (retired) return;
        retired = true;
        prompt = null;
        departed = null;
        selected = undefined;
        page.removeEventListener("focusin", onFocus, { capture: true });
    }
    function onFocus(event: FocusEvent) {
        // The event target survives earlier handlers changing activeElement.
        if (!prompt?.contains(event.target as Node | null)) cancel();
    }
    function owns(next: Owner) {
        return next.accountId === owner.accountId && next.address === owner.address && next.visit === owner.visit &&
            next.origin === owner.origin && next.id === owner.id;
    }

    page.addEventListener("focusin", onFocus, { capture: true });
    return {
        approve() { approved = true; },
        depart() {
            if (retired) return;
            const focus = page.activeElement;
            if (approved && prompt?.contains(focus)) departed = focus;
            else cancel();
        },
        expectChannel(next: Owner, channel: Selection | undefined) {
            if (retired) return;
            if (!approved || selected || !owns(next) || !channel) cancel();
            else selected = { id: channel.id, discordId: channel.discordId };
        },
        restore(next: Owner, channel: Selection, title: HTMLElement | null) {
            if (retired) return;
            const previous = departed;
            const expected = selected;
            cancel();
            if (!expected || !owns(next) || expected.id !== channel.id || expected.discordId !== channel.discordId ||
                !previous || previous.isConnected || page.activeElement !== page.body || page.hidden) return;
            const heading = title?.closest<HTMLElement>('h1,h2,h3,h4,h5,h6,[role="heading"]');
            if (!heading?.isConnected || heading.closest('[hidden],[inert],[aria-hidden="true"]') ||
                !heading.getClientRects().length || page.defaultView?.getComputedStyle(heading).visibility !== "visible") return;
            if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
        },
        cancel
    };
}
