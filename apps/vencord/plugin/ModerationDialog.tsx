import "./moderation.css";

import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, showToast, TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { ModerationAction } from "./membershipModeration";
import { type ModerationKind, moderationRefusal, reasonProblem, type Refusal } from "./moderationRules";
import type { Directory } from "./room";
import type { SettingsSource } from "./SettingsScreen";

export type DialogKind = ModerationKind | "unban";
interface Target { id: string; name: string; }

// The choices of Discord's own dialog.
const durations: [seconds: number, label: string][] = [
    [60, "60 seconds"], [300, "5 minutes"], [600, "10 minutes"], [3600, "1 hour"], [86_400, "1 day"], [604_800, "1 week"]
];

// What the action does here, which is not in every point what Discord does.
const texts: Record<DialogKind, { title: string; button: string; done: string; effect: string; conflict: string; }> = {
    timeout: {
        title: "Time out", button: "Time out", done: "was timed out",
        effect: "will be signed out and can neither read nor write here until the timeout ends. They stay a member and keep their roles.",
        conflict: "left or joined again in the meantime. Close this and check the member list."
    },
    endTimeout: {
        title: "Remove timeout from", button: "Remove timeout", done: "is no longer timed out",
        effect: "can sign in, read and write here again at once.",
        conflict: "has no timeout that is still running, or has left."
    },
    kick: {
        title: "Kick", button: "Kick", done: "was kicked",
        effect: "will be signed out, leave this community and lose all roles. They can join again, with a new invite if the community asks for one. Their messages stay.",
        conflict: "left or joined again in the meantime. Close this and check the member list."
    },
    ban: {
        title: "Ban", button: "Ban", done: "was banned",
        effect: "will be signed out, leave this community and lose all roles. They cannot join again, not even with a new invite, until someone removes the ban. Their messages stay.",
        conflict: "is already banned."
    },
    unban: {
        title: "Remove ban of", button: "Remove ban", done: "is no longer banned",
        effect: "can join again, as a new member without roles. A timeout that is still running will apply again.",
        conflict: "is not banned any more."
    }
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

const reasonTexts = {
    empty: "Use at least one visible character, or leave this empty.",
    long: "Use at most 512 characters.",
    characters: "Remove line breaks, invisible characters and characters that change the text direction."
};

function refusalNow(server: Directory, source: SettingsSource, kind: DialogKind, target: Target) {
    if (source.ended()) return "ended";
    return kind === "unban" ? undefined : moderationRefusal(server, source.session.memberId, target.id, kind);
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
    // already kick or ban. Start in the first field instead.
    useEffect(() => {
        const frame = requestAnimationFrame(() => form.current?.querySelector("input")?.focus());
        return () => cancelAnimationFrame(frame);
    }, []);
    useEffect(() => {
        closed.current = false;
        const stop = source.subscribe(() => setServer(source.current()));
        return () => {
            closed.current = true;
            stop();
        };
    }, [source]);

    const text = texts[kind];
    const problem = reason ? reasonProblem(reason) : undefined;
    const refusal = unclear ? undefined : refusalNow(server, source, kind, target);

    function compose(): ModerationAction | undefined {
        const shared = { target: target.id, ...reason && { reason } };
        if (kind === "ban" || kind === "unban") return { kind, ...shared };
        const generation = source.current().members.find(member => member.id === target.id)?.generation;
        if (generation === undefined) return undefined;
        return kind === "timeout" ? { kind, generation, seconds, ...shared } : { kind, generation, ...shared };
    }

    async function send() {
        if (busy || refusal || problem) return;
        const action = unclear?.action ?? compose();
        if (!action) return setFailure("The community has not said which membership this is about. Close this and try again.");
        const attempt = unclear ?? { action, id: crypto.randomUUID() };
        setBusy(true);
        setFailure(undefined);
        const { state } = await source.session.moderate(attempt.action, attempt.id).catch(() => ({ state: "indeterminate" as const }));
        // The list changes in every case but one, also when this window has closed.
        if (state !== "indeterminate") source.refresh();
        if (state === "done") {
            showToast({ text: `${target.name} ${text.done}.`, variant: "success" });
            onDone?.();
        }
        if (closed.current) return;
        if (state === "done") return modal.onClose();
        setBusy(false);
        setUnclear(state === "indeterminate" ? attempt : undefined);
        setFailure({
            indeterminate: "The community did not confirm this. It may have happened. Try again to find out. Nothing is done twice.",
            denied: "The community refused this. Your roles or theirs may have changed.",
            conflict: `${target.name} ${text.conflict}`,
            unauthorized: refusals.ended,
            invalid: "The community did not accept this request."
        }[state]);
    }

    const notice = refusal ? refusals[refusal] : failure;
    const locked = busy || !!unclear;
    const fieldId = "ic-moderation-reason";
    return <Modal {...modal} role="alertdialog" title={<>{text.title} <bdi>{target.name}</bdi></>}
        notice={notice ? { message: notice, type: "critical" } : undefined}
        actions={[
            { text: "Cancel", variant: "secondary", onClick: modal.onClose },
            {
                text: unclear ? "Try again" : text.button, onClick: send, loading: busy, disabled: busy || !!refusal || !!problem,
                variant: kind === "endTimeout" || kind === "unban" ? "primary" : "critical-primary"
            }
        ]}>
        <div className="ic-moderation" ref={form}>
            <Paragraph><bdi>{target.name}</bdi> {text.effect}</Paragraph>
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

export function openModeration(source: SettingsSource, target: Target, kind: DialogKind, onDone?: () => void) {
    openModal(modal => <ModerationDialog modal={modal} source={source} target={target} kind={kind} onDone={onDone} />);
}
