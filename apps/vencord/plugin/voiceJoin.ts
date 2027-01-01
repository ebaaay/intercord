// Starts the one voice call of this window, and keeps it apart from Discord's own
// calls. Only reads Discord's store, and never changes its call.
import { React, SelectedChannelStore, showToast } from "@webpack/common";

import { voice } from "./voice";
import type { VoiceCallState, VoicePlace } from "./voiceCall";
import { inDiscordCall } from "./voiceScreen";
import type { VoiceSeat } from "./voiceSignal";

/** Only the desktop app can open the socket of a call. */
export const canCall = !!voice;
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

type Call = NonNullable<ReturnType<typeof useVoiceCall>>;
const callIn = (call: Call | undefined, accountId: string, address: string) =>
    call && call.place.accountId === accountId && call.place.address === address ? call : undefined;

/** The same, if the call is in this community. Redraws its caller for everyone who speaks, so use it low in a view. */
export const useCallIn = (accountId: string, address: string) => callIn(useVoiceCall(), accountId, address);

/** For a click, without following the call. */
export function inChannel(accountId: string, address: string, channelId: string) {
    const state = voice?.snapshot();
    return !!state?.place && state.phase !== "idle" && !!callIn({ ...state, place: state.place }, accountId, address) && state.place.channelId === channelId;
}
