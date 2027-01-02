// The voice call of this window, with the real devices. Undefined without the
// desktop app, because only its main process can open the socket.
import { voiceNative } from "./api";
import { captureVoice, playVoice } from "./voiceAudio";
import { createVoiceCall } from "./voiceCall";
import { parseVoiceSignalJson } from "./voiceSignal";

export const voice = voiceNative && createVoiceCall({
    native: voiceNative,
    newKey: () => crypto.randomUUID(),
    clicked: () => navigator.userActivation.isActive,
    decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq),
    capture: () => captureVoice({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
    play: playVoice,
    peer: configuration => new RTCPeerConnection(configuration),
    now: () => performance.now(),
    random: () => Math.random()
});

// Without waiting for the old connection to fail.
if (voice) window.addEventListener("online", () => voice.networkChanged());
