import { Button } from "@components/Button";
import { useRef, useState } from "@webpack/common";

import type { StageStep } from "./stageCall";
import { ownSteps, stepText } from "./stageScreen";
import { voice } from "./voice";
import type { VoiceCallState } from "./voiceCall";

/** Runs one step at a time, and keeps what there is to say about the last one. */
export function useSteps() {
    const [busy, setBusy] = useState(false);
    const [said, say] = useState<string>();
    const running = useRef(false);
    async function act(step: StageStep) {
        if (!voice || running.current) return;
        running.current = true;
        setBusy(true);
        say(undefined);
        const result = await voice.stageStep(step);
        running.current = false;
        setBusy(false);
        say(stepText(step.do, result?.state));
    }
    return { busy, said, act };
}

/** An invitation opens nothing by itself. Only "Accept" opens the microphone. */
export function StageInvitation({ busy, act }: Pick<ReturnType<typeof useSteps>, "busy" | "act">) {
    return <div className="ic-stage-invitation" role="group" aria-label="Invitation to speak">
        <p role="alert"><strong>You’re invited to speak.</strong> If you accept, your microphone is used and everyone here can hear you.</p>
        <div className="ic-stage-buttons">
            <Button type="button" size="small" disabled={busy} onClick={() => void act({ do: "speak" })}>Accept</Button>
            <Button type="button" size="small" variant="secondary" disabled={busy} onClick={() => void act({ do: "decline" })}>Decline</Button>
        </div>
    </div>;
}

/** What a member does for themselves, for the panel and for the stage's own view. */
export function StageControls({ call }: { call: VoiceCallState; }) {
    const { busy, said, act } = useSteps();
    const { invited, raised, speak, raise, back } = ownSteps(call);
    return <>
        {invited && <StageInvitation busy={busy} act={act} />}
        {(raise || raised || speak || back) && <div className="ic-stage-buttons">
            {raise && <Button type="button" size="small" disabled={busy} onClick={() => void act({ do: "raise" })}>Request to Speak</Button>}
            {raised && <Button type="button" size="small" variant="secondary" disabled={busy} onClick={() => void act({ do: "lower" })}>Cancel Request</Button>}
            {speak && <Button type="button" size="small" disabled={busy} onClick={() => void act({ do: "speak" })}>Speak on Stage</Button>}
            {back && <Button type="button" size="small" variant="secondary" onClick={() => voice?.listen()}>Move to Audience</Button>}
        </div>}
        {raised && <p role="status">You raised your hand. A moderator can invite you to speak.</p>}
        {said && <p role="status" className="ic-stage-said">{said}</p>}
    </>;
}
