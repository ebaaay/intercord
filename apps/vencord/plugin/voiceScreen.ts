// What the screens say about a call, and what their buttons do. No Discord in
// here, so the voice harness runs the same code.
import type { VoiceCall, VoiceCallState } from "./voiceCall";
import type { VoiceEnd } from "./voiceEngineTypes";

// The SFU can process the audio, see docs/voice-chat.md, "Privacy model".
export const hostHears = "The host of this community can hear the call.";
export const inDiscordCall = "You’re in a call in Discord. Leave it first, then join here.";

export const noPanel = "Intercord can’t show calls in this version of Discord or keep them apart from Discord’s own, so it can’t start one. Update Intercord.";

const ends: Record<VoiceEnd, string | undefined> = {
    leave: undefined,
    lost: undefined,
    session: "Your sign-in to this community has ended. Sign in again to join.",
    denied: "You don’t have permission to join this voice channel.",
    expired: "The call was lost.",
    authority: "The call ended because your permissions or the channel changed.",
    full: "This voice channel is full.",
    replaced: "You joined a call from another device or window.",
    unavailable: "Couldn’t reach the community’s voice server.",
    protocol: "The call ended because of an error.",
    microphone: undefined,
    discord: "The call ended because you joined one in Discord.",
    unsupported: "This community has voice calls turned off, or you’re no longer signed in."
};

const removals = { kicked: "You were kicked from this community.", banned: "You were banned from this community." };

function microphoneText(error?: string) {
    if (error === "NotAllowedError") return "Discord isn’t allowed to use your microphone. Allow it in your system’s settings, then join again.";
    if (error === "NotFoundError" || error === "OverconstrainedError") return "No microphone was found. Connect one, then join again.";
    return "Your microphone couldn’t be opened. Another app may be using it.";
}

const comingBack = "You’ll be back in the call when the community’s voice server answers.";

// The seat of a speaker was lost, and the member still hears the stage. `authority` is a moderator or a lost right,
// and the host does not say which.
const sentBackTexts: Partial<Record<VoiceEnd, string>> = {
    authority: "You’re in the audience now. A moderator moved you, or you may not speak here any more.",
    full: "There’s no free place for another speaker. You’re in the audience.",
    denied: "The invitation is over. You’re in the audience."
};
const closedText = "The connection was lost for a moment. You’re in the audience, and your microphone is closed.";

const phases = { joining: "Connecting", connected: "Voice Connected", reconnecting: "Reconnecting", waiting: "Trying again" } as const;

export type CallTone = "good" | "busy" | "bad";

/** `problem` is why the call ended or waits, in words. */
export function describeCall({ phase, seat, microphone, returning, ended, error, removal, place, stage, moving, sentBack }: VoiceCallState): { title: string; tone: CallTone; problem?: string; } {
    const problem = ended === "microphone" ? microphoneText(error) : ended === "session" && removal ? removals[removal] : ended && ends[ended];
    if (phase === "idle") return { title: "Voice Disconnected", tone: "bad", ...problem && { problem } };
    if (moving) return { title: seat === "publish" ? "Joining the speakers" : "Moving to the audience", tone: "busy" };
    // One text for all tries, which take turns with waits for up to five minutes.
    if (returning) return {
        title: phases.reconnecting, tone: "busy",
        ...phase !== "reconnecting" && !microphone && { problem: comingBack + (seat === "publish" ? " Your microphone is closed until then." : "") }
    };
    if ((place?.stage || stage) && phase === "connected") {
        const why = sentBack && (sentBack === "microphone" ? microphoneText(error) : sentBackTexts[sentBack] ?? closedText);
        const problem = why ?? (error !== undefined ? microphoneText(error) : undefined);
        return { title: seat === "publish" ? "Speaking" : "In the audience", tone: "good", ...problem && { problem } };
    }
    // The call goes on without a microphone, or with the old one.
    const silent = phase === "connected" && error !== undefined;
    return {
        title: phases[phase], tone: phase === "connected" ? "good" : "busy",
        ...silent ? { problem: microphoneText(error) } : phase === "waiting" && problem && { problem }
    };
}

/** In Discord, whoever is deafened is shown as muted too. */
export const soundsMuted = ({ muted, deafened }: { muted: boolean; deafened: boolean; }) => muted || deafened;

type Controls = Pick<VoiceCall, "snapshot" | "setMuted" | "setDeafened">;

/** As in Discord, unmuting also ends deafening. */
export function toggleMuted(call: Controls) {
    const state = call.snapshot();
    const muted = !soundsMuted(state);
    if (state.deafened) call.setDeafened(false);
    if (state.muted !== muted) call.setMuted(muted);
}

/** The mute of before stays for when it ends. */
export function toggleDeafened(call: Controls) {
    call.setDeafened(!call.snapshot().deafened);
}
