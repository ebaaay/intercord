// The microphone and the speakers of a voice call. Uses only browser APIs, so
// the voice harness runs the same code.
import type { VoicePlayback } from "./voiceEngine";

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
