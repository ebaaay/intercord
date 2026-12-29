// The microphone and the speakers of a voice call. Uses only browser APIs, so
// the voice harness runs the same code.
import type { VoiceTurn } from "./voiceSignal";

export interface VoicePlayback {
    setSilent(silent: boolean): void;
    stop(): void;
}

export function voicePeerConfiguration({ urls, username, credential }: VoiceTurn): RTCConfiguration {
    return { iceServers: [{ urls, username, credential }], iceTransportPolicy: "relay", bundlePolicy: "max-bundle" };
}

export function stopVoiceCapture(stream?: MediaStream): void {
    for (const track of stream?.getTracks() ?? []) track.stop();
}

export interface CaptureSettings {
    deviceId?: string;
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
}

export function captureVoice({ deviceId, ...processing }: CaptureSettings): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
        audio: { ...processing, channelCount: 1, ...deviceId && { deviceId: { exact: deviceId } } }
    });
}

// A media element for each slot, not Web Audio, so that Chromium's echo
// cancellation knows what is played.
export function playVoice(track: MediaStreamTrack): VoicePlayback {
    const element = new Audio();
    element.muted = true;
    element.srcObject = new MediaStream([track]);
    void element.play().catch(() => {});
    return {
        setSilent(silent) { element.muted = silent; },
        stop() {
            element.muted = true;
            element.pause();
            element.srcObject = null;
        }
    };
}
