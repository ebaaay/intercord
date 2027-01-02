// Starts the one voice call of this window, and keeps it apart from Discord's own
// calls. Only reads Discord's store, and never changes its call.
import { React, SelectedChannelStore, showToast } from "@webpack/common";

import type { PicturesState } from "./pictures";
import { pictures, voice } from "./voice";
import { duringCalls, type VoiceCallState, type VoicePlace } from "./voiceCall";
import { silentInDiscord } from "./voiceDevices";
import { inDiscordCall, noPanel } from "./voiceScreen";
import type { VoiceSeat } from "./voiceSignal";

/** Only the desktop app can open the socket of a call. */
export const canCall = !!voice;
/**
 * Vesktop shows a picker of its own. Discord's desktop app refuses the screen, and its camera is not checked yet, so
 * there members can only watch.
 */
export const canShare = () => "VesktopNative" in globalThis && !!navigator.mediaDevices?.getDisplayMedia;
/** Undefined if this version of Discord cannot tell. */
export function discordCallRunning() {
    try {
        return !!SelectedChannelStore.getVoiceChannelId();
    } catch {
        return undefined;
    }
}

function endForDiscord() {
    if (discordCallRunning()) voice?.leave("discord");
}
if (voice) duringCalls(voice, () => {
    SelectedChannelStore.addChangeListener(endForDiscord);
    return () => SelectedChannelStore.removeChangeListener(endForDiscord);
});

// Discord can move or remove the panel's place. Without the panel nobody would see
// that the microphone is open, so no call starts, and a running one ends.
const PANEL_GONE_MS = 2000;
let panels = 0;
let gone: ReturnType<typeof setTimeout> | undefined;

/** For the panel, while it is on screen. Discord may build its place anew during a call. */
export function panelShown() {
    panels += 1;
    clearTimeout(gone);
    return () => {
        panels -= 1;
        if (!panels) gone = setTimeout(() => voice?.leaveIf(() => true), PANEL_GONE_MS);
    };
}

/** Call from a click only. It opens the microphone. */
export function joinVoice(place: VoicePlace, seat: VoiceSeat) {
    if (!voice) return;
    const inDiscord = discordCallRunning();
    if (inDiscord) return showToast({ text: inDiscordCall, variant: "critical" });
    // Nothing would keep the two calls apart.
    if (inDiscord === undefined || !panels) return showToast({ text: noPanel, variant: "critical" });
    // Discord's own button is right below the panel, so its state must not mislead.
    if (silentInDiscord()) voice.setMuted(true);
    void voice.join(place, seat);
}

const none = () => () => {};
const noPictures: PicturesState = { shared: {}, watched: {}, quality: { camera: 360, screen: 720 } };
const nothingShown = () => noPictures;
const noCall = () => undefined;

/** Undefined while there is no call and nothing to say about the last one. */
export function useVoiceCall(): VoiceCallState & { place: VoicePlace; } | undefined {
    const state = React.useSyncExternalStore(voice?.subscribe ?? none, voice?.snapshot ?? noCall);
    return state?.place && { ...state, place: state.place };
}

/** What this member shares and watches. */
export const usePictures = () => React.useSyncExternalStore(pictures?.subscribe ?? none, pictures?.snapshot ?? nothingShown);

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
