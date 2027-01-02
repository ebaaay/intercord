// The voice call of this window, with the real devices. Undefined without the
// desktop app, because only its main process can open the socket.
import { voiceNative } from "./api";
import { createMediaCapture, receivePicture, screenDevice, sendPicture } from "./mediaCapture";
import { createPictures } from "./pictures";
import { createVoiceCall, duringCalls } from "./voiceCall";
import { captureChosen, chosenCamera, followChoices, playChosen } from "./voiceDevices";
import { parseVoiceSignalJson, parseVoiceSignalV2Json } from "./voiceSignal";

const shared = {
    newKey: () => crypto.randomUUID(),
    clicked: () => navigator.userActivation.isActive,
    decode: (text, seq, version) => (version === 2 ? parseVoiceSignalV2Json : parseVoiceSignalJson)(text, "gateway", seq, true),
    peer: configuration => new RTCPeerConnection(configuration),
    now: () => performance.now(),
    random: () => Math.random()
} satisfies Partial<Parameters<typeof createVoiceCall>[0]>;
export const voice = voiceNative && createVoiceCall({ ...shared, native: voiceNative, capture: captureChosen, play: playChosen });
/** The cameras and screens of that call. */
export const pictures = voice && voiceNative && createPictures({
    ...shared, voice, native: voiceNative, capture: createMediaCapture({ camera: chosenCamera, screen: screenDevice }), send: sendPicture, receive: receivePicture
});

if (voice) {
    // Without waiting for the old connection to fail.
    window.addEventListener("online", () => {
        voice.networkChanged();
        pictures?.networkChanged();
    });
    duringCalls(voice, () => followChoices(voice.changeMicrophone, () => voice.setMuted(true)));
}
