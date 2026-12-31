import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { Paragraph } from "@components/Paragraph";
import { copyWithToast, getIntlMessageFromHash } from "@utils/discord";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, React, Select, TextInput, useEffect, useRef, useState } from "@webpack/common";

import { CommunityIcon } from "./CommunityIcon";
import type { Invite, InviteCreated } from "./api";
import { inviteText } from "./inviteCodes";
import type { InviteActions } from "./inviteActions";
import { forumMemberName } from "./memberProfile";
import type { Pin } from "./rail";
import { formatWait } from "./rateLimit";
import { membersAt } from "./SettingsScreen";

const choiceIdPrefix = "ic-invite-choice-";

// The overlay overwrites buttonProps' aria-expanded with its top-level value.
// Supply that value for our choices so a closed popup is announced as closed.
export const inviteChoicePatch = {
    find: '"data-mana-component":"select"',
    group: true,
    replacement: [{
        match: /("aria-label":\i,buttonRef:\i,)(?=buttonProps:\{\.\.\.null!=(\i)\?\{id:\2\}:\{\},.{0,80}?role:"combobox","aria-haspopup":"listbox","aria-controls":\i\?\i:void 0,"aria-expanded":(\i))/,
        replace: '$1"aria-expanded":$2?.startsWith("' + choiceIdPrefix + '")?$3:void 0,'
    }, {
        match: /(\{id:(\i),required:\i,label:\i,disabled:\i\}=\i,\{isOpen:[^{}]+\}=\(0,\i\.\i\)\(\),\i=)(\i\.useId\(\))(?=,\{options:\i,groups:\i,loading:\i\})/,
        replace: '$1($2?.startsWith("' + choiceIdPrefix + '")?$2+"-options-":"")+$3'
    }]
};

// The listbox uses its ID for keyboard navigation without putting it on the DOM node.
export const inviteListboxPatch = {
    find: '"data-mana-component":"listbox"',
    replacement: {
        match: /(\.\.\.(\i),role:"listbox",tabIndex:\i,"aria-multiselectable":"multiple"===\i,)/,
        replace: '$1id:$2["data-list-id"]?.startsWith("' + choiceIdPrefix + '")?$2["data-list-id"]:void 0,'
    }
};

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

export function Choice({ label, options, value, change, disabled }: {
    label: string; options: { label: string; value: number; }[]; value: number; change: (value: number) => void; disabled: boolean;
}) {
    const id = choiceIdPrefix + React.useId();
    // Vencord types the label of a Select as a boolean.
    return <section>
        <Paragraph weight="medium">{label}</Paragraph>
        <Select options={options} isDisabled={disabled} isSelected={option => option === value} select={change} serialize={String}
            closeOnSelect {...{ id, "aria-label": label } as object} />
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
    // The copy button takes the place of the create button. The second half of a
    // double click must not replace what is on the clipboard.
    const shown = useRef(0);

    async function create() {
        if (working.current) return;
        working.current = true;
        setBusy(true);
        const id = attempt.current ??= crypto.randomUUID();
        const next = await actions.create(age, uses, id).catch(() => ({ state: "ended" as const }));
        if (next.state !== "unknown") attempt.current = undefined;
        working.current = false;
        setBusy(false);
        shown.current = performance.now();
        setResult(next);
    }

    if (result?.state === "created") {
        const text = inviteText(pin.address, result.code);
        const { maxUses, expires } = result.invite;
        return <Modal {...modal} title={getIntlMessageFromHash("Sd8Ixw")} subtitle={<><CommunityIcon address={pin.address} name={pin.name} /> {pin.name}</>} actions={[
            { text: "Create another", variant: "secondary", onClick: () => setResult(undefined) },
            { text: "Copy invite", variant: "primary", onClick: () => {
                if (performance.now() - shown.current >= 500) copyWithToast(text, "Invite copied");
            } }
        ]}>
            <Flex flexDirection="column" gap={12}>
                <TextInput aria-label="Invite" value={text} readOnly spellCheck={false} onChange={() => {}} />
                <div role="status">
                    <Paragraph>{maxUses === 1 ? "One person" : `Up to ${maxUses} people`} can join with this invite
                        until {new Date(expires).toLocaleString()}.</Paragraph>
                    <Paragraph>Copy it now. It is shown only this once.</Paragraph>
                </div>
                <Paragraph>Anyone who sees it can use it. To join, they paste it in Intercord’s own settings: Vencord, Plugins, Intercord, “Add a server”.</Paragraph>
                <Paragraph>It doesn’t work in Discord’s “Join a Server”, which would send it to Discord.</Paragraph>
            </Flex>
        </Modal>;
    }

    const message = !result || busy ? "" : {
        ended: ended(),
        used: "The invite was created, but its code can’t be shown any more: it has been used or revoked, or it expired. Create another one if you need it.",
        denied: "You don’t have permission to create invites here. Ask someone who manages this community for one.",
        refused: "The community refused this invite. Nothing was created. Choose a shorter time or fewer uses, or ask its operator.",
        limited: "There are too many invites right now. " + (result.state === "limited" && result.retryAfterMs
            ? `You can try again in ${formatWait(Math.ceil(result.retryAfterMs / 1000))}.`
            : "Revoke one that you no longer need, or try again later."),
        unknown: "No clear answer came back, so the invite may exist. Try again to find out. This won’t make a second one."
    }[result.state];
    return <Modal {...modal} title={getIntlMessageFromHash("Sd8Ixw")} subtitle={<><CommunityIcon address={pin.address} name={pin.name} /> {pin.name}</>} actions={[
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
    const status = useRef<HTMLDivElement>(null);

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
        // The row goes, and its buttons with it. Keep the focus in the dialog, on the answer.
        status.current?.focus();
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

    return <Modal {...modal} title={list && !list.all ? "Invites you made" : "Invites"} subtitle={<><CommunityIcon address={pin.address} name={pin.name} /> {pin.name}</>} actions={[
        { text: "Refresh", variant: "secondary", disabled: busy, onClick: () => void run(() => read()) },
        { text: "Done", variant: "primary", onClick: modal.onClose }
    ]}>
        <div ref={status} role="status" tabIndex={-1}><Paragraph>{message}</Paragraph></div>
        {list && (list.invites.length ? <ul className="ic-invites" aria-label="Invites">
            {list.invites.map(invite => {
                const who = invite.inviter === null ? "Added by the operator"
                    : invite.inviter === actions.memberId ? "Made by you" : "Made by " + forumMemberName(membersAt(pin.address), invite.inviter);
                const left = invite.maxUses === null ? `${invite.remaining} left`
                    : `${invite.maxUses - invite.remaining} of ${invite.maxUses} used`;
                const asked = confirming === invite.id;
                return <li key={invite.id}>
                    <div>
                        <Paragraph weight="medium">{who}</Paragraph>
                        <Paragraph>{left} · Expires {new Date(invite.expires).toLocaleString()}</Paragraph>
                    </div>
                    {/* One button that changes keeps the focus. It stays at the end of the row, under the
                        pointer, so a double click on "Revoke" ends on "Keep". */}
                    <Flex gap={8}>
                        {asked && <Button size="small" variant="dangerPrimary" disabled={busy} onClick={() => revoke(invite)}>Revoke now</Button>}
                        <Button size="small" variant={asked ? "secondary" : "dangerSecondary"} disabled={busy}
                            aria-label={asked ? undefined : `Revoke invite. ${who}, ${left}`}
                            onClick={() => setConfirming(asked ? undefined : invite.id)}>{asked ? "Keep" : "Revoke"}</Button>
                    </Flex>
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
