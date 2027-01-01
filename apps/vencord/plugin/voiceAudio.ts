// The microphone and the speakers of a voice call. Uses only browser APIs, so
// the voice harness runs the same code.
import type { VoiceTurn } from "./voiceSignal";

export interface VoicePlayback {
    setSilent(silent: boolean): void;
    /** From 0 to 1. */
    setVolume(volume: number): void;
    /** An ID of Chromium's, or an empty one for the system's default. */
    setSpeaker(deviceId: string): void;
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
        setVolume(volume) { element.volume = volume; },
        // If that fails, the sound stays where it is.
        setSpeaker(deviceId) { if (deviceId !== element.sinkId) void element.setSinkId(deviceId).catch(() => {}); },
        stop() {
            element.muted = true;
            element.pause();
            element.srcObject = null;
        }
    };
}

export function wireVoiceMedia(
    peer: RTCPeerConnection, stream: MediaStream | undefined, playbacks: VoicePlayback[],
    play: (track: MediaStreamTrack) => VoicePlayback, slots: number
): void {
    const [track] = stream?.getAudioTracks() ?? [];
    if (track) peer.addTransceiver(track, { direction: "sendonly", sendEncodings: [{ maxBitrate: 64_000 }] });
    else peer.addTransceiver("audio", { direction: "inactive" });
    for (let slot = 0; slot < slots; slot += 1) {
        playbacks.push(play(peer.addTransceiver("audio", { direction: "recvonly" }).receiver.track));
    }
}
