// What the screens say about a stage, and who is where in it. No Discord in here.
import type { StageResult, StageStep } from "./stageCall";
import type { Participant } from "./voiceEngineTypes";
import type { VoiceCallState } from "./voiceCall";

/** A stage and a voice channel have no messages, and no # before their name. */
export const hasCalls = (type: string) => type === "voice" || type === "stage";
export const nameMark = (type: string) => hasCalls(type) ? "" : "#";

export interface OnStage { speakers: Participant[]; audience: Participant[]; }

/** The host gives a slot to everybody who can be heard, except to the member themselves. */
export function onStage({ participants, seat, place }: VoiceCallState): OnStage {
    const own = place?.memberId;
    const speaks = (entry: Participant) => entry.member === own ? seat === "publish" : entry.slot !== null;
    const people = [...participants.values()];
    return { speakers: people.filter(speaks), audience: people.filter(entry => !speaks(entry)) };
}

/** What this member can do for themselves now. */
export function ownSteps({ phase, seat, stage, place, moving }: VoiceCallState) {
    const own = place?.memberId;
    const ready = phase === "connected" && !moving && !!place?.stage && own !== undefined;
    const listening = ready && seat === "listen";
    const invited = listening && !!stage?.invited.includes(own);
    const raised = listening && !!stage?.hands.includes(own);
    return {
        invited, raised,
        // A moderator needs to ask nobody.
        speak: listening && !invited && !!place.stage!.canModerate,
        raise: listening && !invited && !raised && place.stage!.canAsk && !place.stage!.canModerate,
        back: ready && seat === "publish"
    };
}

const refusals: Partial<Record<StageResult["state"], string>> = {
    full: "There’s no free place for another speaker. Someone has to go back to the audience first.",
    limited: "That was too fast. Wait a moment.",
    unauthorized: "Your sign-in to this community has ended.",
    unclear: "Couldn’t reach the community. Try again."
};

/** Why a step did not work, or that its end is still on the way. Undefined if there is nothing to say. */
export function stepText(step: StageStep["do"], state: StageResult["state"] | undefined): string | undefined {
    if (state === undefined || state === "done") return undefined;
    if (state === "closing") return "The community is still closing their microphone. They may be heard for up to a minute.";
    if (state === "gone") return step === "invite" || step === "back" ? "They’re not in this stage any more." : "You’re not in this stage any more.";
    if (state === "denied") return step === "speak" ? "You can’t speak here now. The invitation may be over."
        : step === "raise" ? "You can’t ask to speak here." : "You can’t decide who speaks here any more.";
    return refusals[state] ?? "That didn’t work.";
}
