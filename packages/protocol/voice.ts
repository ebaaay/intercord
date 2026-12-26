export interface VoiceChatCapability {
    version: 1;
    transport: "sfu";
    encryption: "dtls-srtp";
    audioOnly: true;
}

// Limits count UTF-8 bytes, like the gateway decoder.
export const MAX_VOICE_SIGNAL_CHARS = 65_536;
export const MAX_VOICE_SDP_CHARS = 16_384;
export const MAX_VOICE_CANDIDATE_CHARS = 4_096;
export const MAX_VOICE_ERROR_CODE_CHARS = 64;

type VoiceSeat = "listen" | "publish";

export type VoiceSignal =
    | { version: 1; type: "join"; channel_id: string; seat: VoiceSeat; }
    | { version: 1; type: "offer"; sdp: string; }
    | { version: 1; type: "answer"; sdp: string; }
    | { version: 1; type: "candidate"; candidate: string; sdp_mid?: string; sdp_mline_index?: number; }
    | { version: 1; type: "renew"; }
    | { version: 1; type: "leave"; }
    | { version: 1; type: "mute"; muted: boolean; }
    | { version: 1; type: "error"; code: string; };

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
    throw new Error("Invalid voice signaling message");
}

function exact(value: Record<string, unknown>, keys: string[]): void {
    const expected = keys.slice().sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) invalid();
}

function byteLength(value: string): number {
    return new TextEncoder().encode(value).length;
}

function boundedText(value: unknown, maximum: number): value is string {
    return typeof value === "string" && value.length > 0 && byteLength(value) <= maximum &&
        !value.includes("\u0000") && ![...value].some(character => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    });
}

function validChannelId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validCandidate(value: unknown): value is string {
    return boundedText(value, MAX_VOICE_CANDIDATE_CHARS) && !value.includes("://");
}

export function parseVoiceChatCapability(value: unknown): VoiceChatCapability {
    if (!record(value)) {
        throw new Error("Unsupported voice chat capability");
    }
    const capability = value as Record<string, unknown>;
    if (Object.keys(capability).length !== 4 || capability.version !== 1 ||
        capability.transport !== "sfu" || capability.encryption !== "dtls-srtp" ||
        capability.audioOnly !== true) {
        throw new Error("Unsupported voice chat capability");
    }
    return { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
}

export function parseVoiceSignal(value: unknown): VoiceSignal {
    if (!record(value) || value.version !== 1 || typeof value.type !== "string") invalid();
    switch (value.type) {
        case "join":
            exact(value, ["version", "type", "channel_id", "seat"]);
            if (!validChannelId(value.channel_id) || (value.seat !== "listen" && value.seat !== "publish")) invalid();
            return { version: 1, type: "join", channel_id: value.channel_id, seat: value.seat };
        case "offer":
        case "answer":
            exact(value, ["version", "type", "sdp"]);
            if (!boundedText(value.sdp, MAX_VOICE_SDP_CHARS)) invalid();
            return { version: 1, type: value.type, sdp: value.sdp };
        case "candidate": {
            if (!(Object.keys(value).length >= 3 && Object.keys(value).length <= 5) ||
                !Object.keys(value).every(key => ["version", "type", "candidate", "sdp_mid", "sdp_mline_index"].includes(key))) invalid();
            if (!validCandidate(value.candidate)) invalid();
            const hasSdpMid = Object.prototype.hasOwnProperty.call(value, "sdp_mid");
            const hasSdpMlineIndex = Object.prototype.hasOwnProperty.call(value, "sdp_mline_index");
            const sdpMid = value.sdp_mid;
            const sdpMlineIndex = value.sdp_mline_index;
            if (hasSdpMid && !boundedText(sdpMid, 256)) invalid();
            if (hasSdpMlineIndex &&
                (typeof sdpMlineIndex !== "number" || !Number.isSafeInteger(sdpMlineIndex) ||
                    sdpMlineIndex < 0 || sdpMlineIndex > 128)) invalid();
            return {
                version: 1,
                type: "candidate",
                candidate: value.candidate,
                ...hasSdpMid && { sdp_mid: sdpMid as string },
                ...hasSdpMlineIndex && { sdp_mline_index: sdpMlineIndex as number },
            };
        }
        case "renew":
            exact(value, ["version", "type"]);
            return { version: 1, type: "renew" };
        case "leave":
            exact(value, ["version", "type"]);
            return { version: 1, type: "leave" };
        case "mute":
            exact(value, ["version", "type", "muted"]);
            if (typeof value.muted !== "boolean") invalid();
            return { version: 1, type: "mute", muted: value.muted };
        case "error":
            exact(value, ["version", "type", "code"]);
            if (!boundedText(value.code, MAX_VOICE_ERROR_CODE_CHARS) || !/^[A-Za-z0-9_-]+$/.test(value.code)) invalid();
            return { version: 1, type: "error", code: value.code };
        default:
            invalid();
    }
}

function whitespace(value: string, index: number): number {
    while (index < value.length && /\s/.test(value[index])) index += 1;
    return index;
}

function stringEnd(value: string, start: number): number {
    if (value[start] !== '"') invalid();
    for (let index = start + 1; index < value.length; index += 1) {
        if (value[index] === "\\") {
            index += 1;
            continue;
        }
        if (value[index] === '"') return index + 1;
    }
    invalid();
}

function jsonValueEnd(value: string, start: number): number {
    const first = value[start];
    if (first === '"') return stringEnd(value, start);
    if (first === "{") return jsonObjectEnd(value, start);
    if (first === "[") return jsonArrayEnd(value, start);
    let index = start;
    while (index < value.length && !/[,\]}\s]/.test(value[index])) index += 1;
    if (index === start) invalid();
    return index;
}

function jsonObjectEnd(value: string, start: number): number {
    let index = whitespace(value, start + 1);
    const keys = new Set<string>();
    if (value[index] === "}") return index + 1;
    while (index < value.length) {
        if (value[index] !== '"') invalid();
        const end = stringEnd(value, index);
        let key: unknown;
        try { key = JSON.parse(value.slice(index, end)); } catch { invalid(); }
        if (typeof key !== "string" || keys.has(key)) invalid();
        keys.add(key);
        index = whitespace(value, end);
        if (value[index] !== ":") invalid();
        index = whitespace(value, jsonValueEnd(value, whitespace(value, index + 1)));
        if (value[index] === "}") return index + 1;
        if (value[index] !== ",") invalid();
        index = whitespace(value, index + 1);
    }
    invalid();
}

function jsonArrayEnd(value: string, start: number): number {
    let index = whitespace(value, start + 1);
    if (value[index] === "]") return index + 1;
    while (index < value.length) {
        index = whitespace(value, jsonValueEnd(value, index));
        if (value[index] === "]") return index + 1;
        if (value[index] !== ",") invalid();
        index = whitespace(value, index + 1);
    }
    invalid();
}

export function parseVoiceSignalJson(value: unknown): VoiceSignal {
    if (typeof value !== "string" || value.length === 0 || byteLength(value) > MAX_VOICE_SIGNAL_CHARS) invalid();
    const start = whitespace(value, 0);
    const end = jsonValueEnd(value, start);
    if (whitespace(value, end) !== value.length) invalid();
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { invalid(); }
    return parseVoiceSignal(parsed);
}
