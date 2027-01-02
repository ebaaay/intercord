// The voice call of this window, with the real devices. Undefined without the
// desktop app, because only its main process can open the socket.
import { voiceNative } from "./api";
import { createVoiceCall, duringCalls } from "./voiceCall";
import { captureChosen, followChoices, playChosen } from "./voiceDevices";
import { parseVoiceSignalJson, parseVoiceSignalV2Json } from "./voiceSignal";

export const voice = voiceNative && createVoiceCall({
    native: voiceNative,
    newKey: () => crypto.randomUUID(),
    clicked: () => navigator.userActivation.isActive,
    decode: (text, seq, version) => (version === 2 ? parseVoiceSignalV2Json : parseVoiceSignalJson)(text, "gateway", seq, true),
    capture: captureChosen,
    play: playChosen,
    peer: configuration => new RTCPeerConnection(configuration),
    now: () => performance.now(),
    random: () => Math.random()
});

if (voice) {
    // Without waiting for the old connection to fail.
    window.addEventListener("online", () => voice.networkChanged());
    duringCalls(voice, () => followChoices(voice.changeMicrophone, () => voice.setMuted(true)));
}
