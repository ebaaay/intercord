import type { VoicePlayback } from "./voiceAudio";
import type { GatewayVoiceSignal, VoiceClosedReason, VoiceParticipant, VoiceSeat } from "./voiceSignal";

export interface VoiceWire {
    send(text: string): void;
    close(): void;
}

export interface VoiceWireHandlers {
    message(text: string): void;
    /** `status` is the HTTP status of a refused upgrade. */
    close(status?: number): void;
}

export interface VoiceDevices {
    /** Checks one frame strictly and throws on any fault. `seq` is the number it must have. */
    decode(text: string, seq: number): GatewayVoiceSignal;
    connect(handlers: VoiceWireHandlers): VoiceWire;
    /** Opens the microphone. Called only after the member chose to join as a speaker. */
    capture(): Promise<MediaStream>;
    play(track: MediaStreamTrack): VoicePlayback;
    peer(configuration: RTCConfiguration): RTCPeerConnection;
    /** Milliseconds from a clock that never jumps. */
    now(): number;
    random(): number;
}

/** `microphone` and `discord` come from this side: no microphone, or the member joined a call in Discord. */
export type VoiceEnd = VoiceClosedReason | "microphone" | "discord";
export type VoicePhase = "idle" | "joining" | "connected" | "reconnecting" | "waiting";

export interface VoiceSnapshot {
    phase: VoicePhase;
    channelId?: string;
    seat?: VoiceSeat;
    muted: boolean;
    deafened: boolean;
    /** Whether a microphone track is live now. */
    microphone: boolean;
    participants: ReadonlyMap<string, VoiceParticipant>;
    speaking: ReadonlySet<string>;
    /** Why the last call ended, or why the next try waits. */
    ended?: VoiceEnd;
    error?: unknown;
}
