// Starts the one voice call of this window, and keeps it apart from Discord's own
// calls. Only reads Discord's store, and never changes its call.
import { React, SelectedChannelStore, showToast } from "@webpack/common";

import { voice } from "./voice";
import type { VoiceCallState, VoicePlace } from "./voiceCall";
import { inDiscordCall } from "./voiceScreen";
import type { VoiceSeat } from "./voiceSignal";

export const discordCallRunning = () => !!SelectedChannelStore.getVoiceChannelId();

let watching = false;
function endForDiscord() {
    if (discordCallRunning()) voice?.leave("discord");
}
if (voice) {
    const call = voice;
    call.subscribe(() => {
        const running = call.snapshot().phase !== "idle";
        if (running === watching) return;
        watching = running;
        if (running) SelectedChannelStore.addChangeListener(endForDiscord);
        else SelectedChannelStore.removeChangeListener(endForDiscord);
    });
}

/** Call from a click only. It opens the microphone. */
export function joinVoice(place: VoicePlace, seat: VoiceSeat) {
    if (!voice) return;
    if (discordCallRunning()) return showToast({ text: inDiscordCall, variant: "critical" });
    void voice.join(place, seat);
}

const none = () => () => {};
const noCall = () => undefined;

/** Undefined while there is no call and nothing to say about the last one. */
export function useVoiceCall(): VoiceCallState & { place: VoicePlace; } | undefined {
    const state = React.useSyncExternalStore(voice?.subscribe ?? none, voice?.snapshot ?? noCall);
    return state?.place && { ...state, place: state.place };
}
