import type { VoicePlayback } from "./voiceAudio";
import type { GatewayVoiceSignal, VoiceClosedReason, VoiceParticipant, VoiceSeat, VoiceTurn } from "./voiceSignal";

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

/** The last three come from this side: no microphone, the member joined a call in Discord, or the main process started none. */
export type VoiceEnd = VoiceClosedReason | "microphone" | "discord" | "unsupported";
export type VoicePhase = "idle" | "joining" | "connected" | "reconnecting" | "waiting";

export interface VoiceSnapshot {
    phase: VoicePhase;
    channelId?: string;
    seat?: VoiceSeat;
    muted: boolean;
    deafened: boolean;
    /** Whether a microphone track is live now. */
    microphone: boolean;
    /** The member was in this call and it is coming back by itself. */
    returning: boolean;
    participants: ReadonlyMap<string, VoiceParticipant>;
    speaking: ReadonlySet<string>;
    /** Why the last call ended, or why the next try waits. */
    ended?: VoiceEnd;
    error?: unknown;
}

export type Timer = "answer" | "lease" | "renew" | "resume" | "hold" | "connect" | "disconnected" | "restart" | "steady" | "retry";

export interface Link {
    abort: AbortController;
    wire?: VoiceWire;
    sent: number;
    received: number;
    ready: boolean;
    resume: boolean;
    closed: boolean;
    readyAt: number;
    /** Treats the connection as lost. */
    fail(): void;
}

export interface Call {
    channelId: string;
    seat: VoiceSeat;
    link?: Link;
    stream?: MediaStream;
    peer?: RTCPeerConnection;
    playbacks: VoicePlayback[];
    /** The offer whose answer is missing. */
    offering: boolean;
    /** Its answer is here and being applied. */
    applying: boolean;
    /** The socket was lost before the answer came, so the host may have used the offer already. */
    unanswered: boolean;
    /** The gateway keeps a seat only once it has answered the first offer. */
    answered: boolean;
    offeredAt: number;
    renewedAt: number;
    /** When the host last confirmed the seat, on both clocks. */
    seenAt?: { monotonic: number; wall: number; };
    restart: boolean;
    turn?: VoiceTurn;
    /** From the last `ready`. Only this call can resume its seat. */
    resumeToken?: string;
    /** The next `participants` is the whole room, not a change. */
    wholeRoom: boolean;
    resumes: number;
    /** Counts the choices of a microphone. Only the last one is used. */
    choice: number;
    /** Candidates that came before the answer they belong to. */
    early: RTCIceCandidateInit[];
}
