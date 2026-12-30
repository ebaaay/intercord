// Handing a community to another member: the entries in the menu of a member and
// their dialogs. The community decides. A member may receive it only after
// agreeing, and the host has no way to tell a member that they are being asked.
import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Menu, Modal, openModal, useEffect, useRef, useState } from "@webpack/common";

import { cancel, discordText } from "./discordText";
import type { MenuOrigin } from "./ModerationMenu";
import { pressGuard } from "./pressGuard";
import type { OwnershipView } from "./room";
import type { SettingsSource } from "./SettingsScreen";
import type { ViewIds } from "./viewIds";

export interface OwnershipOffer {
    source: SettingsSource;
    // Unset until the host has said who the owner is.
    current: () => OwnershipView | undefined;
    // Reads the ownership again, after a change or an unclear answer.
    changed: () => void;
    // The revision for which this member has already agreed.
    agreed: { current: number; };
}

interface Target { id: string; name: string; discordId?: string; profile?: object; }
type Kind = "transfer" | "agree";

const offers = new WeakMap<ViewIds, OwnershipOffer>();
export function offerOwnership(ids: ViewIds, offer: OwnershipOffer) {
    offers.set(ids, offer);
    return () => { if (offers.get(ids) === offer) offers.delete(ids); };
}

function offered({ source, current, agreed }: OwnershipOffer, member: string): Kind | undefined {
    const state = source.ended() ? undefined : current();
    const me = source.session.memberId;
    if (!state || member === me) return undefined;
    if (state.owner === me) return state.targets?.some(target => target.member === member) ? "transfer" : undefined;
    return state.owner === member && state.revision > agreed.current ? "agree" : undefined;
}

export function canChangeOwnership(ids: ViewIds, member: string) {
    const offer = offers.get(ids);
    return !!offer && !!offered(offer, member);
}

// Not a component, because Discord's menu accepts only its own items as children.
export function ownershipItem(ids: ViewIds, target: Target, from: MenuOrigin) {
    const offer = offers.get(ids);
    const kind = offer && offered(offer, target.id);
    if (!kind) return null;
    const action = () => {
        from.close?.();
        openOwnership(offer, target, kind, from.restoreFocus);
    };
    return <Menu.MenuGroup key="ownership">
        {kind === "transfer"
            ? <Menu.MenuItem id="intercord-transfer" label={discordText("Z5s7PM", "Transfer Ownership")} color="danger" action={action} />
            : <Menu.MenuItem id="intercord-agree" label="Agree to become the owner" action={action} />}
    </Menu.MenuGroup>;
}

interface Props {
    modal: RenderModalProps;
    offer: OwnershipOffer;
    target: Target;
    kind: Kind;
    // Tells the caller how to answer Escape and a click outside.
    onLeave: (leave: () => void) => void;
}

export function OwnershipDialog({ modal, offer, target, kind, onLeave }: Props) {
    const [state, setState] = useState<"confirm" | "submitting" | "failed" | "agreed">("confirm");
    const [sure, setSure] = useState(false);
    const busy = useRef(false);
    const guard = useRef<ReturnType<typeof pressGuard> | undefined>(undefined);
    useEffect(() => {
        const { stop } = guard.current = pressGuard();
        return stop;
    }, []);
    const { session, current } = offer.source;
    const transfer = kind === "transfer";
    const community = <bdi>{current().name}</bdi>;

    function close() {
        if (busy.current) return;
        if (transfer && state === "failed" && !offer.source.ended()) offer.changed();
        modal.onClose();
    }
    onLeave(close);

    async function confirm() {
        // The ref blocks a second click before React publishes the busy state.
        if (busy.current || !guard.current?.ready() || state !== "confirm" || transfer && !sure) return;
        // The owner may have changed since the menu was open.
        if (offered(offer, target.id) !== kind) return setState("failed");
        busy.current = true;
        setState("submitting");
        try {
            if (transfer) {
                await session.transfer(target.id);
                offer.changed();
                offer.source.refresh();
                modal.onClose();
            } else {
                offer.agreed.current = (await session.consentOwnership()).revision;
                setState("agreed");
            }
        } catch {
            // Denied, stale or unclear. Never retry by itself: opening this again
            // starts from what the host says then.
            setState("failed");
        } finally {
            busy.current = false;
        }
    }

    const submitting = state === "submitting";
    const failure = transfer
        ? "Couldn’t complete the ownership transfer. The member may not have agreed yet, the ownership may have changed, or the request was denied. It was not tried again."
        : "Couldn’t record that you agree. The ownership may have changed or the request was denied. It was not tried again.";
    const done = state === "failed" || state === "agreed";
    return <Modal {...modal} onClose={close} role="alertdialog"
        title={transfer ? discordText("Z5s7PM", "Transfer Ownership") : "Agree to become the owner"}
        notice={state === "failed" ? { message: failure, type: "critical" } : undefined}
        actions={done ? [{ text: "Close", variant: "secondary", onClick: close }] : [
            { text: cancel(), variant: "secondary", onClick: close, disabled: submitting },
            transfer
                ? { text: "Confirm transfer", variant: "critical-primary", onClick: confirm, loading: submitting, disabled: submitting || !sure }
                : { text: "Agree", variant: "primary", onClick: confirm, loading: submitting, disabled: submitting }
        ]}>
        {state === "agreed" ? <Paragraph role="status">You agreed. The owner can now transfer {community} to you.</Paragraph>
            : transfer ? <div className="ic-ownership">
                <Paragraph>Transfer ownership of {community} to <bdi>{target.name}</bdi>? This takes effect immediately, and you will remain a member without owner-only controls.</Paragraph>
                {target.profile && target.discordId && <Paragraph>This community says this is the Discord account {target.discordId}. Nobody has checked that.</Paragraph>}
                <Paragraph>They must agree first: they right-click your name in the member list and choose “Agree to become the owner”.</Paragraph>
                <label>
                    <input type="checkbox" checked={sure} disabled={submitting || done} onChange={event => setSure(event.currentTarget.checked)} />
                    <span>I understand that {community} will belong to <bdi>{target.name}</bdi>.</span>
                </label>
            </div> : <Paragraph>Allow <bdi>{target.name}</bdi>, the current owner of {community}, to transfer ownership to you? This does not transfer ownership now, and it ends when the owner changes.</Paragraph>}
    </Modal>;
}

function openOwnership(offer: OwnershipOffer, target: Target, kind: Kind, restoreFocus?: () => void) {
    let leave = () => {};
    openModal(modal => <OwnershipDialog modal={modal} offer={offer} target={target} kind={kind} onLeave={next => { leave = next; }} />,
        { onCloseRequest: () => leave(), onCloseCallback: restoreFocus });
}
