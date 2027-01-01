import "./moderation.css";

import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, showToast, TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { ModerationAction } from "./membershipModeration";
import { type ModerationKind, moderationRefusal, reasonProblem, type Refusal } from "./moderationRules";
import type { Directory } from "./room";
import type { SettingsSource } from "./SettingsScreen";

export type DialogKind = ModerationKind | "unban";
interface Target {
    id: string;
    name: string;
    // From the ban list, for someone who is no member.
    discordId?: string;
    // Whether the list that it was chosen from shows this name twice.
    alike?: boolean;
}

// The choices of Discord's own dialog.
const durations: [seconds: number, label: string][] = [
    [60, "60 seconds"], [300, "5 minutes"], [600, "10 minutes"], [3600, "1 hour"], [86_400, "1 day"], [604_800, "1 week"]
];

// What the action does here, which is not in every point what Discord does.
const texts: Record<DialogKind, { title: string; button: string; done: string; effect: string; conflict: string; }> = {
    timeout: {
        title: "Time out", button: "Time out", done: "was timed out",
        effect: "can still read, but can’t write, upload or join voice here until the timeout ends. They stay signed in and keep their roles.",
        conflict: "left or joined again in the meantime."
    },
    endTimeout: {
        title: "Remove timeout from", button: "Remove timeout", done: "is no longer timed out",
        effect: "can write here again at once.",
        conflict: "has no timeout that is still running, or has left."
    },
    kick: {
        title: "Kick", button: "Kick", done: "was kicked",
        effect: "will be signed out, leave this community and lose all roles. They can join again, with a new invite if the community asks for one. Invites that they made stop working. Their messages stay.",
        conflict: "left or joined again in the meantime."
    },
    ban: {
        title: "Ban", button: "Ban", done: "was banned",
        effect: "will be signed out, leave this community and lose all roles. They cannot join again, not even with a new invite, until someone removes the ban. Invites that they made stop working. Their messages stay.",
        conflict: "is already banned."
    },
    unban: {
        title: "Remove ban of", button: "Remove ban", done: "is no longer banned",
        effect: "can join again, as a new member without roles. A timeout that is still running will apply again.",
        conflict: "is not banned any more."
    }
};

// Where the result shows after an answer that did not settle it.
const listed = "Someone who may ban members can see the result in the list of bans.";
const running = "Someone who may time out members can right-click them to see whether a timeout is running.";
const places: Record<DialogKind, string> = {
    timeout: running, endTimeout: running, kick: "The member list shows whether they are still here.", ban: listed, unban: listed
};

const refusals: Record<Refusal, string> = {
    ended: "Your session here has ended. Sign in again first.",
    right: "You no longer have the permission for this.",
    self: "You can’t do this to yourself.",
    owner: "Nobody can do this to the owner.",
    rank: "Their highest role is equal to yours or above it.",
    administrator: "Nobody can time out an administrator. Take the role away first.",
    gone: "They are not a member any more."
};

const rejoined = "They left or joined again since you opened this. Close this and check the member list.";

const reasonTexts = {
    empty: "Use at least one visible character, or leave this empty.",
    long: "Use at most 512 characters.",
    characters: "Remove line breaks, invisible characters and characters that change the text direction."
};

function refusalNow(server: Directory, ended: boolean, me: string, kind: DialogKind, target: Target): Refusal | undefined {
    if (ended) return "ended";
    if (kind === "unban") return server.can?.ban ? undefined : "right";
    return moderationRefusal(server, me, target.id, kind);
}

function generationOf(server: Directory, target: Target) {
    return server.members.find(member => member.id === target.id)?.generation;
}

// A name is only what the community claims, and two members can have the same
// short one. Then the ID says which one this is. Only the community vouches for
// it, as in the details of a member.
function whoIsMeant(server: Directory, target: Target, before?: Directory["members"][number]) {
    // Somebody who leaves meanwhile can still be banned, so keep saying who it is.
    const person = server.members.find(member => member.id === target.id) ?? before;
    const alike = target.alike || server.members.some(member => member.name === target.name && member.id !== target.id);
    if (!alike && !person?.profile) return undefined;
    const discordId = target.discordId ?? person?.discordId;
    return (alike ? "Someone else here has the same short name. " : "") + (discordId
        ? `This community says this is the Discord account ${discordId}. Nobody has checked that.`
        : `This one has the Intercord ID ${target.id}.`);
}

interface Props {
    modal: RenderModalProps;
    source: SettingsSource;
    target: Target;
    kind: DialogKind;
    onDone?: () => void;
}

export function ModerationDialog({ modal, source, target, kind, onDone }: Props) {
    const [server, setServer] = useState(source.current);
    const [ended, setEnded] = useState(source.ended);
    const [listed] = useState(() => source.current().members.find(member => member.id === target.id));
    // The membership that this window is about. Never act on a later one.
    const [generation] = useState(() => generationOf(source.current(), target));
    const [seconds, setSeconds] = useState(durations[0][0]);
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    // Sent without a clear answer. Exactly the same must be sent again, because
    // the host may have saved it, so the fields are locked until it answers.
    const [unclear, setUnclear] = useState<{ action: ModerationAction; id: string; }>();
    const closed = useRef(false);
    const form = useRef<HTMLDivElement>(null);
    // Discord puts the focus on the last button, so that a stray Enter would
    // already kick or ban. Start in the first field instead. Until that has had
    // the focus, the button does nothing. A field that never gets it, for example
    // in a window behind another one, must not block the button for good.
    const ready = useRef(false);
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const frame = requestAnimationFrame(() => {
            form.current?.querySelector("input")?.focus();
            timer = setTimeout(() => { ready.current = true; }, 500);
        });
        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
        };
    }, []);
    useEffect(() => {
        closed.current = false;
        const update = () => {
            setServer(source.current());
            setEnded(source.ended());
        };
        update();
        const stop = source.subscribe(update);
        return () => {
            closed.current = true;
            stop();
        };
    }, [source]);

    const text = texts[kind];
    const problem = reason ? reasonProblem(reason) : undefined;
    // The member list can change before the answer to our own request is here,
    // and after an unclear answer because of it. Neither is a reason to stop.
    const refusal = busy || unclear ? undefined : refusalNow(server, ended, source.session.memberId, kind, target);
    const personal = kind === "ban" || kind === "unban";
    const changed = !busy && !unclear && !refusal && !personal && generationOf(server, target) !== generation;

    function compose(): ModerationAction | undefined {
        const shared = { target: target.id, ...reason && { reason } };
        if (kind === "ban" || kind === "unban") return { kind, ...shared };
        if (generation === undefined) return undefined;
        return kind === "timeout" ? { kind, generation, seconds, ...shared } : { kind, generation, ...shared };
    }

    async function send() {
        if (!ready.current || busy || refusal || changed || problem) return;
        const action = unclear?.action ?? compose();
        if (!action) return setFailure("The community has not said which membership this is about. Close this and try again.");
        const attempt = unclear ?? { action, id: crypto.randomUUID() };
        setBusy(true);
        setFailure(undefined);
        const result = await source.session.moderate(attempt.action, attempt.id).catch(() => ({ state: "indeterminate" as const }));
        const { state } = result;
        // The list may have changed in every other case, also when this window has closed.
        if (state !== "indeterminate" && state !== "limited") source.refresh();
        if (state === "done") {
            // The audio can go on for as long as the last grant of a call, which is a minute.
            const closing = "voice" in result ? " The community is still closing their voice call. That can take up to a minute." : "";
            showToast({ text: `${target.name} ${text.done}.${closing}`, variant: "success" });
            onDone?.();
        }
        if (state === "done") return closed.current ? undefined : modal.onClose();
        // Only a conflict says something about an earlier unclear attempt. The
        // host refuses the others before it looks for what it has saved.
        const open = state === "indeterminate" || !!unclear && state !== "conflict";
        const relisted = kind === "timeout" || kind === "kick";
        const said = {
            indeterminate: "The community did not confirm this. It may have happened. " +
                (closed.current ? places[kind] : "Try again to find out. Nothing is done twice."),
            limited: `The community is getting too many requests, so ${unclear ? "it is still not clear whether this happened" : "nothing was done"}. ` +
                `Try again in ${"seconds" in result ? result.seconds : 1} seconds.`,
            denied: "The community refused this. Your roles or theirs may have changed.",
            conflict: `${target.name} ${text.conflict}` + (relisted ? closed.current ? " Check the member list." : " Close this and check the member list." : ""),
            unauthorized: refusals.ended,
            invalid: "The community did not accept this request."
        }[state] + (unclear && open && state !== "indeterminate" && state !== "limited"
            ? ` It is still not clear whether the first try worked. ${places[kind]}` : "");
        // Nobody sees the window any more, and silence would look like success.
        if (closed.current) return showToast({ text: `${text.title} ${target.name}: ${said}`, variant: "critical" });
        setBusy(false);
        setUnclear(open ? attempt : undefined);
        setFailure(said);
    }

    const notice = refusal ? refusals[refusal] : changed ? rejoined : failure;
    const meant = whoIsMeant(server, target, listed);
    const locked = busy || !!unclear;
    const fieldId = "ic-moderation-reason";
    // Discord also uses the title as the name for screen readers, so it is text.
    return <Modal {...modal} role="alertdialog" title={`${text.title} ${target.name}`}
        notice={notice ? { message: notice, type: "critical" } : undefined}
        actions={[
            { text: "Cancel", variant: "secondary", onClick: modal.onClose },
            {
                text: unclear ? "Try again" : text.button, onClick: send, loading: busy, disabled: busy || !!refusal || changed || !!problem,
                variant: kind === "endTimeout" || kind === "unban" ? "primary" : "critical-primary"
            }
        ]}>
        <div className="ic-moderation" ref={form} onFocus={() => { ready.current = true; }}>
            <Paragraph><bdi>{target.name}</bdi> {text.effect}</Paragraph>
            {meant && <Paragraph>{meant}</Paragraph>}
            {kind === "timeout" && <fieldset disabled={locked}>
                <legend>Duration</legend>
                <div className="ic-moderation-durations">
                    {durations.map(([value, label]) => <label key={value}>
                        <input type="radio" name="ic-moderation-duration" checked={value === seconds} onChange={() => setSeconds(value)} />
                        <span>{label}</span>
                    </label>)}
                </div>
            </fieldset>}
            <section>
                <label htmlFor={fieldId}>Reason (optional)</label>
                <TextInput id={fieldId} value={reason} maxLength={null} disabled={locked} onChange={setReason}
                    aria-label="Reason (optional)" aria-invalid={!!problem} aria-describedby={fieldId + "-help"} />
                <div id={fieldId + "-help"} className={problem && "ic-settings-problem"}>
                    {problem ? reasonTexts[problem] : `Kept with the community’s record of this. ${Array.from(reason).length} of 512 characters`}
                </div>
            </section>
        </div>
    </Modal>;
}

interface Options { onDone?: () => void; restoreFocus?: () => void; }

export function openModeration(source: SettingsSource, target: Target, kind: DialogKind, { onDone, restoreFocus }: Options = {}) {
    openModal(modal => <ModerationDialog modal={modal} source={source} target={target} kind={kind} onDone={onDone} />,
        { onCloseCallback: restoreFocus });
}
