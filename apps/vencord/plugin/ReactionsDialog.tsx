import { Button } from "@components/Button";
import type { RenderModalProps } from "@vencord/discord-types";
import { getIntlMessage } from "@utils/discord";
import { closeModal, Modal, openModal, React, showToast, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import type { Member, Message } from "./chat";
import { ColoredName } from "./ColoredName";
import { MemberAvatar } from "./DiscordMessage";
import { discordText } from "./discordText";
import { refusedByHost } from "./draft";
import { neutralName } from "./memberProfile";
import type { Reaction, ReactorsPage } from "./membershipReactions";
import { RateLimitedResponse } from "./rateLimit";
import { reactionError, ReactionEmoji } from "./Reactions";

interface View {
    messages?: Message[];
    members: Member[];
    // With MANAGE_MESSAGES, and only outside a timeout. The host decides anyway.
    managed: boolean;
    // The host's marker of the last change that may concern the message. The same count can stand for other members.
    changeOf: (message: string) => string | undefined;
    reactors: (message: Message, emoji: string, after?: string) => Promise<ReactorsPage>;
    // One member's reaction, or without an emoji all of the message.
    remove: (message: Message, emoji?: string, member?: string) => Promise<void>;
}

// Menus and dialogs are outside the conversation, so they read its latest state here.
function createStore(first: View) {
    let view = first;
    const listeners = new Set<() => void>();
    const find = (id: string) => view.messages?.find(message => message.id === id && message.reactions);
    return {
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        view: () => view,
        find,
        offers: (id: string) => find(id) && (view.managed ? "manage" as const : "view" as const),
        update(next: View) {
            view = next;
            listeners.forEach(listener => listener());
        }
    };
}
type Store = ReturnType<typeof createStore>;

export const viewReactions = () => discordText("wikODq", "View Reactions");
export const removeAllReactions = () => discordText("ZbtGBm", "Remove All Reactions");

export function useReactionDetails(view: View) {
    const store = useMemo(() => createStore(view), []);
    const dialog = useRef<{ key: string; message: string; manages: boolean; } | undefined>(undefined);
    useLayoutEffect(() => {
        store.update(view);
        const { current } = dialog;
        // Without the message, its reactions or the right, there is nothing left to show or confirm.
        if (current && (!store.find(current.message) || current.manages && !view.managed)) closeModal(current.key);
    });
    useLayoutEffect(() => () => {
        // An open menu outlives the channel and must not offer what was loaded.
        store.update({ ...store.view(), messages: undefined });
        if (dialog.current) closeModal(dialog.current.key);
    }, []);
    function open(message: string, manages: boolean, restoreFocus?: () => void) {
        const offered = store.offers(message);
        if (!offered || manages && offered !== "manage") return;
        const Dialog = manages ? RemoveAllDialog : ReactionsDialog;
        const key = openModal(modal => <Dialog modal={modal} store={store} id={message} />, {
            onCloseCallback() {
                dialog.current = undefined;
                restoreFocus?.();
            }
        });
        dialog.current = { key, message, manages };
    }
    return { subscribe: store.subscribe, offers: store.offers, open };
}

export type ReactionDetails = ReturnType<typeof useReactionDetails>;

interface DialogProps { modal: RenderModalProps; store: Store; id: string; }

function RemoveAllDialog({ modal, store, id }: DialogProps) {
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const mounted = useRef(false);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    async function remove() {
        const message = store.find(id);
        if (busy || !message) return;
        setBusy(true);
        setFailure(undefined);
        try {
            await store.view().remove(message);
            modal.onClose();
        } catch (error) {
            const text = reactionError(error);
            // A refusal soon closes this dialog, which would look like success.
            if (!mounted.current || refusedByHost(error)) showToast({ text, variant: "critical" });
            if (!mounted.current) return;
            setBusy(false);
            setFailure(text);
        }
    }
    return <Modal {...modal} role="alertdialog" title={removeAllReactions()}
        subtitle={discordText("VpjOCo", "Are you sure you want to remove all reactions from this message?")}
        notice={failure ? { message: failure, type: "critical" } : undefined}
        actions={[
            { text: getIntlMessage("CANCEL"), variant: "secondary", onClick: modal.onClose, disabled: busy },
            { text: removeAllReactions(), variant: "critical-primary", onClick: remove, loading: busy, disabled: busy }
        ]} />;
}

// The control with the focus, and which of the remove buttons it is, or -1.
type Used = { control: Element; index: number; } | undefined;

const counted = ({ emoji, count }: Reaction) => `${emoji}, ${count} ${count === 1 ? "reaction" : "reactions"}`;

function ReactionsDialog({ modal, store, id }: DialogProps) {
    React.useSyncExternalStore(store.subscribe, store.view);
    const message = store.find(id);
    const reactions = message?.reactions ?? [];
    const [chosen, choose] = useState(reactions[0]?.emoji);
    const shown = reactions.find(({ emoji }) => emoji === chosen) ?? reactions[0];
    // An emoji that went away and comes back must not take the view back.
    useLayoutEffect(() => { if (shown) choose(shown.emoji); }, [shown?.emoji]);
    const body = useRef<HTMLDivElement>(null);
    const used = useRef<Used>(undefined);
    // Discord would start at the button that closes the dialog.
    useLayoutEffect(() => {
        const frame = requestAnimationFrame(() => body.current?.querySelector<HTMLElement>("[aria-current]")?.focus());
        return () => cancelAnimationFrame(frame);
    }, []);
    return <Modal {...modal} title={discordText("gHp0C4", "Reactions")}>
        <div className="ic-reactors" ref={body} onFocus={event => {
            used.current = { control: event.target, index: Array.from(body.current?.querySelectorAll("li button") ?? []).indexOf(event.target) };
        }} onBlur={event => {
            if (event.relatedTarget && !body.current?.contains(event.relatedTarget)) used.current = undefined;
        }}>
            <nav aria-label={discordText("gHp0C4", "Reactions")}>
                {reactions.map(entry => <button key={entry.emoji} type="button" aria-label={counted(entry)}
                    aria-current={entry === shown ? "true" : undefined} onClick={() => choose(entry.emoji)}>
                    <ReactionEmoji emojiName={entry.emoji} size="reaction" animated={false} />
                    <span>{entry.count}</span>
                </button>)}
            </nav>
            {message && shown && <Reactors key={shown.emoji} message={message} emoji={shown.emoji} view={store.view()} body={body} used={used} />}
        </div>
    </Modal>;
}

function Reactors({ message, emoji, view, body, used }: {
    message: Message; emoji: string; view: View; body: React.RefObject<HTMLDivElement | null>; used: React.RefObject<Used>;
}) {
    const { managed } = view, change = view.changeOf(message.id);
    const [page, setPage] = useState<ReactorsPage>();
    const [busy, setBusy] = useState(true);
    const [removing, setRemoving] = useState<string>();
    const [failure, setFailure] = useState<{ text: string; retry: "all" | "more"; }>();
    // Apart from the failed read, whose Retry must stay while the list is old.
    const [refusal, setRefusal] = useState<string>();
    const work = useRef({ active: false, busy: false, stale: false, removing: false, pages: 1 }).current;
    const people = useMemo(() => new Map(view.members.map(member => [member.id, member])), [view.members]);

    // Without a page, read as many as there were, and replace them at once.
    async function load(from?: ReactorsPage) {
        if (work.busy) return;
        work.busy = true;
        work.stale = false;
        setBusy(true);
        setFailure(undefined);
        setRefusal(undefined);
        let next = from;
        try {
            for (let i = 0; i < (from ? 1 : work.pages); i++) {
                const read: ReactorsPage = await view.reactors(message, emoji, next?.next);
                if (!work.active) return;
                next = { members: [...next?.members ?? [], ...read.members], next: read.next };
                if (!next.next) break;
            }
            if (from) work.pages++;
            setPage(next);
        } catch (error) {
            if (work.active) setFailure({
                text: error instanceof RateLimitedResponse ? reactionError(error) : "Couldn’t load who reacted.", retry: from ? "more" : "all"
            });
        } finally {
            work.busy = false;
            if (work.active) {
                if (work.stale) void load();
                else setBusy(false);
            }
        }
    }
    useLayoutEffect(() => {
        work.active = true;
        return () => { work.active = false; };
    }, []);
    useLayoutEffect(() => {
        work.stale = true;
        void load();
    }, [change]);

    async function remove(member: string) {
        if (work.removing) return;
        work.removing = true;
        setRemoving(member);
        setRefusal(undefined);
        try {
            await view.remove(message, emoji, member);
            if (work.active) setPage(old => old && { ...old, members: old.members.filter(id => id !== member) });
        } catch (error) {
            const text = reactionError(error);
            // Nobody sees this list any more, and silence would look like success.
            if (work.active) setRefusal(text);
            else showToast({ text, variant: "critical" });
        } finally {
            work.removing = false;
            if (work.active) setRemoving(undefined);
        }
    }

    // The control in use can go away with its reaction, its emoji or the right. Go on
    // beside it. Discord's dialog may already have moved the focus to its first control.
    useLayoutEffect(() => {
        const last = used.current, root = body.current;
        if (!last || !root || last.control.isConnected) return;
        const buttons = root.querySelectorAll<HTMLElement>("li button");
        (buttons[Math.min(last.index, buttons.length - 1)] ?? root.querySelector<HTMLElement>("[aria-current]"))?.focus();
    });

    return <section aria-label={`Members who reacted with ${emoji}`} aria-busy={busy}>
        {!!page?.members.length && <ul>
            {page.members.map(id => {
                // Someone who left keeps their reaction, but the directory has no name for them.
                const member = people.get(id) ?? { id, name: neutralName(id), role: "", color: "" };
                return <li key={id}>
                    <MemberAvatar member={member} size={32} />
                    <bdi className="ic-ellipsis"><ColoredName member={member} /></bdi>
                    {managed && <Button size="iconOnly" variant="secondary" aria-label={`Remove ${emoji} reaction from ${member.name}`}
                        aria-disabled={removing !== undefined} onClick={() => void remove(id)}>
                        <span aria-hidden>×</span>
                    </Button>}
                </li>;
            })}
        </ul>}
        <p role="status">{busy ? page ? "" : "Loading who reacted…" : page?.members.length === 0 && "Nobody has this reaction any more."}</p>
        {failure && <p role="alert">{failure.text}</p>}
        {refusal && <p role="alert">{refusal}</p>}
        {(failure || page?.next) && <Button size="small" variant="secondary" aria-disabled={busy}
            onClick={() => void load(failure?.retry === "all" ? undefined : page)}>
            {failure ? "Retry" : busy ? "Loading…" : "Load more"}
        </Button>}
    </section>;
}
