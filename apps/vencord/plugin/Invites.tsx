import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { Paragraph } from "@components/Paragraph";
import { copyWithToast, getIntlMessageFromHash } from "@utils/discord";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, Select, TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { Invite, InviteCreated } from "./api";
import { inviteText } from "./inviteCodes";
import type { InviteActions } from "./inviteActions";
import type { Pin } from "./rail";
import { formatWait } from "./rateLimit";

const HOUR = 3600;
// Discord's choices, without "Never" and "No limit", which hosts refuse.
export const AGES = [
    { label: "30 minutes", value: HOUR / 2 }, { label: "1 hour", value: HOUR }, { label: "6 hours", value: 6 * HOUR },
    { label: "12 hours", value: 12 * HOUR }, { label: "1 day", value: 24 * HOUR }, { label: "7 days", value: 168 * HOUR }
];
export const USES = [1, 5, 10, 25, 50, 100].map(value => ({ label: value === 1 ? "1 use" : value + " uses", value }));

function ended() {
    return "Your session here has ended. Open the community and sign in again.";
}

function Choice({ label, options, value, change, disabled }: {
    label: string; options: { label: string; value: number; }[]; value: number; change: (value: number) => void; disabled: boolean;
}) {
    // Vencord types the label of a Select as a boolean.
    return <section>
        <Paragraph weight="medium">{label}</Paragraph>
        <Select options={options} isDisabled={disabled} isSelected={option => option === value} select={change} serialize={String}
            closeOnSelect {...{ "aria-label": label } as object} />
    </section>;
}

export function CreateInvite({ modal, pin, actions, manage }: {
    modal: RenderModalProps; pin: Pin; actions: InviteActions; manage: () => void;
}) {
    const [age, setAge] = useState(24 * HOUR);
    const [uses, setUses] = useState(1);
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<InviteCreated | { state: "ended"; }>();
    // One request at a time: two at once return two codes, and only one works.
    // Only a lost answer is asked for again, with the same request.
    const attempt = useRef<string | undefined>(undefined);
    const working = useRef(false);
    const unsure = result?.state === "unknown";

    async function create() {
        if (working.current) return;
        working.current = true;
        setBusy(true);
        const id = attempt.current ??= crypto.randomUUID();
        const next = await actions.create(age, uses, id).catch(() => ({ state: "ended" as const }));
        if (next.state !== "unknown") attempt.current = undefined;
        working.current = false;
        setBusy(false);
        setResult(next);
    }

    if (result?.state === "created") {
        const text = inviteText(pin.address, result.code);
        const { maxUses, expires } = result.invite;
        return <Modal {...modal} title={getIntlMessageFromHash("Sd8Ixw")} subtitle={pin.name} actions={[
            { text: "Create another", variant: "secondary", onClick: () => setResult(undefined) },
            { text: "Copy invite", variant: "primary", onClick: () => copyWithToast(text, "Invite copied") }
        ]}>
            <Flex flexDirection="column" gap={12}>
                <TextInput aria-label="Invite" value={text} readOnly spellCheck={false} onChange={() => {}} />
                <div role="status">
                    <Paragraph>{maxUses === 1 ? "One person" : `Up to ${maxUses} people`} can join with this invite
                        until {new Date(expires).toLocaleString()}.</Paragraph>
                    <Paragraph>Copy it now. It is shown only this once.</Paragraph>
                </div>
                <Paragraph>Whoever gets it pastes it under “Add a server” in Intercord. Anyone who sees it can use it.</Paragraph>
            </Flex>
        </Modal>;
    }

    const message = !result || busy ? "" : {
        ended: ended(),
        used: "Someone has already joined with this invite, so it was delivered. Create another one if you need it.",
        denied: "You don’t have permission to create invites here.",
        refused: "The community refused this invite. Nothing was created.",
        limited: "There are too many invites right now. " + (result.state === "limited" && result.retryAfterMs
            ? `You can try again in ${formatWait(Math.ceil(result.retryAfterMs / 1000))}.`
            : "Revoke one that you no longer need, or try again later."),
        unknown: "No clear answer came back, so the invite may exist. Try again to find out. This won’t make a second one."
    }[result.state];
    return <Modal {...modal} title={getIntlMessageFromHash("Sd8Ixw")} subtitle={pin.name} actions={[
        { text: "Copy address", variant: "secondary", onClick: () => copyWithToast(pin.address) },
        { text: busy ? "Creating…" : unsure ? "Try again" : "Create invite", variant: "primary", disabled: busy, onClick: () => void create() }
    ]}>
        <Flex flexDirection="column" gap={12}>
            <Choice label="Expire after" options={AGES} value={age} change={setAge} disabled={busy || unsure} />
            <Choice label="Max number of uses" options={USES} value={uses} change={setUses} disabled={busy || unsure} />
            <div role="status"><Paragraph>{message}</Paragraph></div>
            <Button variant="secondary" size="small" onClick={() => { modal.onClose(); manage(); }}>See and revoke invites</Button>
        </Flex>
    </Modal>;
}

export function InviteManager({ modal, pin, actions }: { modal: RenderModalProps; pin: Pin; actions: InviteActions; }) {
    const [list, setList] = useState<{ all: boolean; invites: Invite[]; }>();
    const [message, setMessage] = useState("Loading invites…");
    const [confirming, setConfirming] = useState<string>();
    const [busy, setBusy] = useState(false);
    const attempts = useRef(new Map<string, string>());
    const working = useRef(false);

    async function run(work: () => Promise<string>) {
        if (working.current) return;
        working.current = true;
        setBusy(true);
        setMessage(await work().catch(ended));
        working.current = false;
        setBusy(false);
    }
    async function read(done = "") {
        const result = await actions.list();
        if (result.state !== "listed") {
            if (result.state === "denied") setList(undefined);
            return result.state === "denied" ? "You don’t have permission to see invites here."
                : (done && done + " ") + "Couldn’t load the invites. Try again.";
        }
        setList({ all: result.all, invites: result.invites.toSorted((a, b) => (b.created ?? 0) - (a.created ?? 0)) });
        return done;
    }
    function revoke(invite: Invite) {
        void run(async () => {
            const { id } = invite;
            if (!attempts.current.has(id)) attempts.current.set(id, crypto.randomUUID());
            const { state } = await actions.revoke(id, attempts.current.get(id)!);
            if (state !== "unknown") attempts.current.delete(id);
            setConfirming(undefined);
            if (state === "revoked") return read("The invite was revoked. Nobody can join with it any more.");
            if (state === "gone") return read("That invite had already ended.");
            if (state === "denied") return read("You don’t have permission to revoke that invite.");
            if (state === "unknown") return read("No clear answer came back. If the invite is still listed, revoke it again.");
            return "The invite couldn’t be revoked right now. Try again later.";
        });
    }
    useEffect(() => { void run(() => read()); }, []);

    return <Modal {...modal} title={list && !list.all ? "Invites you made" : "Invites"} subtitle={pin.name} actions={[
        { text: "Refresh", variant: "secondary", disabled: busy, onClick: () => void run(() => read()) },
        { text: "Done", variant: "primary", onClick: modal.onClose }
    ]}>
        <div role="status"><Paragraph>{message}</Paragraph></div>
        {list && (list.invites.length ? <ul className="ic-invites" aria-label="Invites">
            {list.invites.map(invite => {
                const who = invite.inviter === null ? "Added by the operator"
                    : invite.inviter === actions.memberId ? "Made by you" : "Made by Member " + invite.inviter.slice(2, 10);
                const left = invite.maxUses === null ? `${invite.remaining} left`
                    : `${invite.maxUses - invite.remaining} of ${invite.maxUses} used`;
                return <li key={invite.id}>
                    <div>
                        <Paragraph weight="medium">{who}</Paragraph>
                        <Paragraph>{left} · Expires {new Date(invite.expires).toLocaleString()}</Paragraph>
                    </div>
                    {confirming === invite.id ? <Flex gap={8}>
                        <Button autoFocus size="small" variant="secondary" disabled={busy} onClick={() => setConfirming(undefined)}>Keep</Button>
                        <Button size="small" variant="dangerPrimary" disabled={busy} onClick={() => revoke(invite)}>Revoke now</Button>
                    </Flex> : <Button size="small" variant="dangerSecondary" disabled={busy} aria-label={`Revoke invite. ${who}, ${left}`}
                        onClick={() => setConfirming(invite.id)}>Revoke</Button>}
                </li>;
            })}
        </ul> : <Paragraph>{list.all ? "There are no working invites." : "You have no working invites."}</Paragraph>)}
    </Modal>;
}

export function openInviteManager(pin: Pin, actions: InviteActions) {
    openModal(props => <InviteManager modal={props} pin={pin} actions={actions} />);
}

export function openCreateInvite(pin: Pin, actions: InviteActions) {
    openModal(props => <CreateInvite modal={props} pin={pin} actions={actions} manage={() => openInviteManager(pin, actions)} />);
}
