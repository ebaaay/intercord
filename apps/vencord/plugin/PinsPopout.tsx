import { Button } from "@components/Button";
import { findExportedComponentLazy } from "@webpack";
import { closeModal, openModal, Modal, Popout, showToast, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import { memberPins } from "./api";
import type { Member, Message } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import { Header } from "./discordParts";
import { forumMemberName } from "./memberProfile";
import { escapeFirst } from "./messageKeys";
import type { PinsPage } from "./membershipPins";
import { type Names, namedText } from "./mentions";
import { limitText, RateLimitedResponse, unlessLimited } from "./rateLimit";
import { whenPopupsClosed } from "./rowFocus";
import type { Room } from "./room";
import { jumpToMessage } from "./searchQuery";
import type { StickerView } from "./emojiList";
import { MessageStickers } from "./Stickers";

export const PinIcon = findExportedComponentLazy("PinIcon");
type Shift = { shiftKey?: boolean; };
type ListPosition = { pages: number; scroll: number; };
type Reading = ReturnType<NonNullable<typeof memberPins>["pins"]>;

function Preview({ message, people, pictures, names, view }: { message: Message; people: Member[]; pictures?: Set<string>; names?: Names; view?: StickerView; }) {
    const { authorId, createdAt, content, attachments, stickers } = message;
    const name = forumMemberName(people, authorId);
    const member = people.find(person => person.id === authorId) ?? { id: authorId, name, role: "", color: "" };
    return <div className="ic-pin-preview">
        <MemberAvatar member={member} size={32} cached={src => pictures?.has(src) === true} />
        <div><bdi>{name}</bdi> <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>
            <div><bdi>{namedText(content, names) || attachments?.map(file => file.filename).join(", ")}</bdi></div>
            {view && stickers && <MessageStickers stickers={stickers} view={view} />}
        </div>
    </div>;
}

function pinError(error: unknown) {
    if (error instanceof RateLimitedResponse) return limitText(error);
    return "Couldn’t confirm the pin change. Check pinned messages and try again.";
}

export function usePins(room: Room, messages: Message[] | undefined, allowed: boolean, change: string | undefined, refresh: () => void, clearFilter: () => void) {
    const { address, server, channel, session } = room;
    const visit = session?.visit;
    const enabled = !!(visit && server.memberPins && memberPins);
    const canPin = enabled && allowed && server.timedOutUntil === undefined;
    const [open, setOpen] = useState(false);
    const [reload, setReload] = useState(0);
    const [refused, setRefused] = useState(false);
    const anchor = useRef<HTMLSpanElement>(null);
    const reading = useRef<Reading | undefined>(undefined);
    const position = useRef<ListPosition>({ pages: 1, scroll: 0 });
    const available = useRef(false);
    useLayoutEffect(() => {
        available.current = enabled;
        return () => { available.current = false; };
    }, [enabled]);
    const dialog = useRef<{ key: string; id?: string; action: string; } | undefined>(undefined);
    const writing = useMemo(() => new Set<string>(), []);
    const restore = () => anchor.current?.querySelector<HTMLElement>('button, [role="button"]')?.focus();
    const close = (focus = true) => {
        setOpen(false);
        position.current = { pages: 1, scroll: 0 };
        if (focus) restore();
    };
    const allowedNow = canPin && !refused;
    useLayoutEffect(() => open && enabled ? escapeFirst("pins", close) : undefined, [open, enabled]);
    const store = useMemo(() => {
        const listeners = new Set<() => void>();
        let rows: Message[] | undefined;
        return {
            subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
            state(id: string) {
                const message = rows?.find(row => row.id === id);
                return message && (message.pinned ? "Unpin Message" : "Pin Message");
            },
            update(next: Message[] | undefined) {
                rows = next;
                listeners.forEach(listener => listener());
            }
        };
    }, []);
    useLayoutEffect(() => {
        store.update(allowedNow ? messages : undefined);
        const pending = dialog.current;
        if (pending?.id && pending.action !== store.state(pending.id)) closeModal(pending.key);
    }, [allowedNow, messages, store]);
    useLayoutEffect(() => () => store.update(undefined), [store]);
    useLayoutEffect(() => {
        if (canPin) setRefused(false);
    }, [canPin, server.catalogRevision]);
    useLayoutEffect(() => {
        if (!enabled) setOpen(false);
        return () => {
            if (dialog.current) closeModal(dialog.current.key);
        };
    }, [allowedNow, enabled]);

    async function write(message: Message, pinned: boolean) {
        if (!memberPins || !visit || writing.has(message.id)) return;
        writing.add(message.id);
        try {
            const result = unlessLimited(await memberPins.pin(address, server.origin, server.id, channel.id, visit, message.id, pinned));
            if (result === "full") showToast({ variant: "critical", text: "This channel has reached the limit of 250 pinned messages." });
            if (result === "refused") {
                setRefused(true);
                showToast({ variant: "critical", text: "You no longer have permission to pin messages here." });
            }
        } catch (error) {
            session?.check();
            showToast({ variant: "critical", text: pinError(error) });
        } finally {
            writing.delete(message.id);
            refresh();
            setReload(value => value + 1);
        }
    }

    function choose(message: Message, event: Shift, focus?: () => void, listed = false) {
        const action = listed ? allowedNow && "Unpin Message" : store.state(message.id);
        if (!action) return;
        const pinned = action === "Pin Message";
        if (event?.shiftKey) {
            if (listed) focus?.();
            return void write(message, pinned);
        }
        const opener = anchor.current;
        if (listed) setOpen(false);
        const key = openModal(modal => <Modal {...modal} title={action} subtitle={pinned
            ? `Pin this message to #${channel.name}?` : `Unpin this message from #${channel.name}?`}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: modal.onClose },
                { text: pinned ? "Pin" : "Unpin", variant: pinned ? "primary" : "critical-primary", onClick: () => {
                    if (listed || store.state(message.id) === action) void write(message, pinned);
                    modal.onClose();
                } }
            ]}><Preview message={message} people={server.members} pictures={room.avatarReceipts} names={room.names} view={room.stickers} /></Modal>, {
            onCloseCallback() {
                dialog.current = undefined;
                if (listed && opener) {
                    whenPopupsClosed(opener.ownerDocument, () => {
                        if (available.current && opener.isConnected) setOpen(true);
                    });
                } else focus?.();
            }
        });
        dialog.current = { key, id: listed ? undefined : message.id, action };
    }

    const header = enabled && <span ref={anchor}>
        <Header.Icon icon={PinIcon} selected={open} tooltip="Pinned Messages" aria-expanded={open} aria-haspopup="dialog"
            onClick={() => open ? close() : setOpen(true)} />
        {open && <Popout targetElementRef={anchor} shouldShow position="bottom" align="right" nudgeAlignIntoViewport animation={Popout.Animation.NONE}
            onRequestClose={() => close(false)} renderPopout={() => <PinList {...{ room, messages, change, reload, reading, position: position.current, visit: visit!, allowed: allowedNow, close, choose, clearFilter }} />}>{() => null}</Popout>}
    </span>;
    return { header, menu: enabled ? { ...store, choose } : undefined };
}

export type PinActions = NonNullable<ReturnType<typeof usePins>["menu"]>;

function PinList({ room, messages, change, reload, reading, position, visit, allowed, close, choose, clearFilter }: {
    reading: React.RefObject<Reading | undefined>;
    room: Room; messages?: Message[]; change?: string; reload: number; position: ListPosition; visit: string; allowed: boolean;
    close: (focus?: boolean) => void; choose: PinActions["choose"]; clearFilter: () => void;
}) {
    const { address, server, channel } = room;
    const [page, setPage] = useState<PinsPage>();
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(true);
    const work = useRef({ active: false, busy: false, refresh: false, retryMore: false }).current;
    const heading = useRef<HTMLButtonElement>(null);
    const scroller = useRef<HTMLDivElement>(null);
    const focusAfterRefresh = useRef<number | undefined>(undefined);
    useLayoutEffect(() => {
        work.active = true;
        heading.current?.focus();
        return () => { work.active = false; };
    }, []);
    useLayoutEffect(() => {
        if (page && scroller.current) scroller.current.scrollTop = position.scroll;
    }, [!!page]);

    useLayoutEffect(() => {
        const index = focusAfterRefresh.current;
        focusAfterRefresh.current = undefined;
        const list = scroller.current;
        if (index === undefined || !list || list.ownerDocument.activeElement !== list.ownerDocument.body) return;
        const next = list.querySelectorAll("article")[index];
        (next?.querySelector("button") ?? next ?? heading.current)?.focus();
    }, [page]);

    function replacePage(nextPage: PinsPage) {
        const list = scroller.current;
        const focused = list?.ownerDocument.activeElement?.closest<HTMLElement>("[data-pin]");
        if (list && focused && focused.parentElement === list && !nextPage.pins.some(pin => pin.message.id === focused.dataset.pin)) {
            const index = Array.from(list.children).indexOf(focused);
            focusAfterRefresh.current = Math.min(index, nextPage.pins.length - 1);
        }
        setPage(nextPage);
    }

    async function load(current?: PinsPage) {
        if (work.busy) return;
        work.busy = true;
        work.refresh = false;
        setBusy(true);
        setError(undefined);
        let rows = current?.pins ?? [];
        let next = current?.next;
        try {
            for (let i = 0; i < (current ? 1 : position.pages); i++) {
                while (reading.current) await reading.current.catch(() => {});
                if (!work.active) return;
                const request = memberPins!.pins(address, server.origin, server.id, channel.id, visit, next);
                reading.current = request;
                const result = unlessLimited(await request.finally(() => { reading.current = undefined; }));
                if (!work.active) return;
                if (result === "revoked") return close();
                const known = new Set(rows.map(pin => pin.message.id));
                rows = [...rows, ...result.pins.filter(pin => !known.has(pin.message.id))];
                next = result.next;
                if (!next) break;
            }
            if (current) position.pages++;
            replacePage({ pins: rows, next });
        } catch (error) {
            if (!work.active) return;
            work.retryMore = !!current;
            setError(error instanceof RateLimitedResponse ? pinError(error) : "Couldn’t load pinned messages. Try again.");
        } finally {
            work.busy = false;
            if (work.active) {
                if (work.refresh) void load();
                else setBusy(false);
            }
        }
    }

    useLayoutEffect(() => {
        work.refresh = true;
        void load();
    }, [visit, address, server.origin, server.id, channel.id, change, reload]);

    return <section role="dialog" aria-label="Pinned Messages" className="ic-pins ic-search-results"
        onKeyDown={event => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            close();
        }}>
        <header><strong>Pinned Messages</strong><Button ref={heading} size="small" variant="secondary" onClick={() => close()}>Close</Button></header>
        <div ref={scroller} className="ic-pins-list" aria-busy={busy && !page} onScroll={event => {
            const list = event.currentTarget;
            position.scroll = list.scrollTop;
            if (page?.next && !error && list.scrollHeight - list.scrollTop - list.clientHeight < 48) void load(page);
        }}>
            {page?.pins.map(({ message }) => <article key={message.id} data-pin={message.id} tabIndex={-1}>
                <Preview message={message} people={server.members} pictures={room.avatarReceipts} names={room.names} view={room.stickers} />
                <div className="ic-pin-actions">
                    {messages?.some(row => row.id === message.id) && <Button size="xs" variant="secondary" onClick={() => {
                        if (!jumpToMessage(message.id)) {
                            clearFilter();
                            requestAnimationFrame(() => jumpToMessage(message.id));
                        }
                        close(false);
                    }}>Jump</Button>}
                    {allowed && <Button size="iconOnly" variant="secondary" className="ic-pin-unpin"
                        aria-label={`Unpin message from ${forumMemberName(server.members, message.authorId)}`} onClick={event =>
                        choose(message, event, () => heading.current?.focus(), true)}>
                        <span aria-hidden>×</span>
                    </Button>}
                </div>
            </article>)}
            <p role="status">{busy && !page ? "Loading pinned messages…" : page?.pins.length === 0 && "No pinned messages yet."}</p>
            {error && <p role="alert">{error}</p>}
            {(error || page?.next) && <Button size="small" disabled={busy} onClick={() => void load(!error || work.retryMore ? page : undefined)}>
                {error ? "Retry" : "Load more"}
            </Button>}
        </div>
    </section>;
}
