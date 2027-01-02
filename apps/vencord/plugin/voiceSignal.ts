// SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-or-later
// Contributions to this file are made under both licenses, see docs/licensing.md.
//
// docs/voice-chat.md defines these messages. The gateway's VoiceSignal module
// has the same limits, and voice-signal-vectors.json tests both decoders.
// Sizes are what a text takes on the wire, in UTF-8. Version 2 adds camera and
// screen, and voice-signal-v2-vectors.json tests it.

/** Receive slots in every offer, and the most people who can publish in a room. */
export const MAX_VOICE_SLOTS = 16;
export const MAX_VOICE_PARTICIPANTS = 64;
/** The session part, then one audio section to send and one for each slot. */
export const MAX_VOICE_SDP_BYTES = 4_096 + (1 + MAX_VOICE_SLOTS) * 1_536;
/** JSON escaping at most doubles a valid description. */
export const MAX_VOICE_SIGNAL_BYTES = 2 * MAX_VOICE_SDP_BYTES + 1_024;
export const MAX_VOICE_CANDIDATE_BYTES = 4_096;

const MAX_SDP_MID_BYTES = 256;
const MAX_TURN_URLS = 4;
const MAX_LEASE_MS = 60_000;
/** The deepest valid message holds a list inside an object inside the message. */
const MAX_DEPTH = 3;

const channelPattern = /^[A-Za-z0-9_-]{1,128}$/;
const memberPattern = /^m_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
/** 32 random bytes. The last character has only sixteen canonical values. */
const tokenPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const turnUrlPattern = /^(turns?):([a-z0-9.-]{1,253}):([1-9][0-9]{0,4})\?transport=(udp|tcp)$/;
/** Only from the main process, which puts checked addresses in place of names. */
const turnUrl6Pattern = /^turn:\[[0-9a-f:.]{2,45}\]:([1-9][0-9]{0,4})\?transport=(udp|tcp)$/;
const hostLabelPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const turnUsernamePattern = /^[0-9]{10}:[A-Za-z0-9_-]{1,64}$/;
const turnCredentialPattern = /^[A-Za-z0-9+/=_-]{16,128}$/;

const closedReasons = [
    "leave", "session", "denied", "expired", "authority", "full", "replaced", "unavailable", "protocol",
] as const;

export type VoiceVersion = 1 | 2;
export type VoiceSeat = "listen" | "publish";
export type PictureSource = "camera" | "screen";
export type PictureSeat = "send" | "watch";
/** `lost` is only for a viewer: the picture was not stopped, and may come back. */
export type VoiceClosedReason = typeof closedReasons[number] | "lost";

export interface VoiceTurn {
    urls: string[];
    username: string;
    credential: string;
    expires_in_ms: number;
}

export interface VoiceParticipant {
    member: string;
    muted: boolean;
    deafened: boolean;
    slot: number | null;
}

type Signal<Type extends string, Fields = unknown> = { version: 1; seq: number; type: Type; } & Fields;

export type ClientVoiceSignal =
    | Signal<"join", { channel_id: string; seat: VoiceSeat; muted: boolean; deafened: boolean; takeover: boolean; resume: string | false; }>
    | Signal<"offer", { sdp: string; }>
    | Signal<"candidate", { candidate: string; sdp_mid?: string; sdp_mline_index?: number; }>
    | Signal<"mute", { muted: boolean; }>
    | Signal<"deafen", { deafened: boolean; }>
    | Signal<"renew">
    | Signal<"leave">;

export type GatewayVoiceSignal =
    | Signal<"ready", { expires_in_ms: number; resumed: boolean; resume_token: string; turn: VoiceTurn; }>
    | Signal<"answer", { sdp: string; }>
    | Signal<"candidate", { candidate: string; sdp_mid?: string; sdp_mline_index?: number; }>
    | Signal<"participants", { set: VoiceParticipant[]; left: string[]; }>
    | Signal<"speaking", { members: string[]; }>
    /** Only in a stage: the raised hands in their order, and who is invited to speak. */
    | Signal<"stage", { hands: string[]; invited: string[]; }>
    | Signal<"closed", { reason: VoiceClosedReason; }>;

export interface VoiceSignals {
    client: ClientVoiceSignal;
    gateway: GatewayVoiceSignal;
}

/** Who shows a picture. At most one member shows each kind in a room. */
export interface VoiceParticipantV2 extends VoiceParticipant {
    camera: boolean;
    screen: boolean;
}

type InV2<Message> = Message extends unknown ? Omit<Message, "version"> & { version: 2; } : never;

export interface VoiceSignalsV2 {
    client: InV2<ClientVoiceSignal>
        | InV2<Signal<"join", { channel_id: string; source: PictureSource; seat: PictureSeat; takeover: boolean; resume: string | false; }>>;
    gateway: InV2<Exclude<GatewayVoiceSignal, { type: "participants"; }>>
        | InV2<Signal<"participants", { set: VoiceParticipantV2[]; left: string[]; }>>;
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
    throw new Error("Invalid voice signaling message");
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
    return record(value) && Object.keys(value).length === keys.length &&
        keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

// Stops at the first character too many, so a huge text costs no more than a
// text at the limit.
function fits(text: string, limit: number): boolean {
    let room = limit;
    for (const character of text) {
        const code = character.codePointAt(0)!;
        room -= code > 0xffff ? 4 : code > 0x7ff ? 3 : code > 0x7f ? 2 : 1;
        if (room < 0) return false;
    }
    return true;
}

function boundedText(value: unknown, maximum: number): value is string {
    if (typeof value !== "string" || value === "" || !fits(value, maximum)) return false;
    // Unpaired surrogates have no UTF-8 form, so the gateway cannot receive them.
    return !/\p{Surrogate}/u.test(value) && ![...value].some(character => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    });
}

function integer(value: unknown, minimum: number, maximum: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function matches(value: unknown, pattern: RegExp): value is string {
    return typeof value === "string" && pattern.test(value);
}

function uniqueList(value: unknown, minimum: number, maximum: number, valid: (item: unknown) => boolean): value is unknown[] {
    return Array.isArray(value) && value.length >= minimum && value.length <= maximum &&
        value.every(valid) && new Set(value).size === value.length;
}

function validMember(value: unknown): boolean {
    return matches(value, memberPattern);
}

function validTurnUrl(value: unknown): boolean {
    const parts = typeof value === "string" ? turnUrlPattern.exec(value) : null;
    return parts !== null && Number(parts[3]) <= 65_535 && !(parts[1] === "turns" && parts[4] === "udp") &&
        parts[2].split(".").every(label => hostLabelPattern.test(label));
}

function validTurn(value: unknown, leaseMs: number, checked: boolean): boolean {
    return exact(value, ["urls", "username", "credential", "expires_in_ms"]) &&
        uniqueList(value.urls, 1, checked ? 2 * MAX_TURN_URLS : MAX_TURN_URLS, url => validTurnUrl(url) || checked && matches(url, turnUrl6Pattern)) &&
        matches(value.username, turnUsernamePattern) && matches(value.credential, turnCredentialPattern) &&
        integer(value.expires_in_ms, 1, leaseMs);
}

function validParticipant(value: unknown): boolean {
    return exact(value, ["member", "muted", "deafened", "slot"]) && validMember(value.member) &&
        typeof value.muted === "boolean" && typeof value.deafened === "boolean" &&
        (value.slot === null || integer(value.slot, 0, MAX_VOICE_SLOTS - 1));
}

function validParticipants(set: unknown, left: unknown): boolean {
    if (!uniqueList(set, 0, MAX_VOICE_PARTICIPANTS, validParticipant) ||
        !uniqueList(left, 0, MAX_VOICE_PARTICIPANTS, validMember) || set.length + left.length === 0) return false;
    const entries = set as VoiceParticipant[];
    const slots = entries.flatMap(entry => entry.slot === null ? [] : [entry.slot]);
    const members = [...entries.map(entry => entry.member), ...left];
    return new Set(slots).size === slots.length && new Set(members).size === members.length;
}

function validCandidate(value: Record<string, unknown>): boolean {
    const optional = ["sdp_mid", "sdp_mline_index"].filter(key => Object.prototype.hasOwnProperty.call(value, key));
    // A browser cannot add a candidate that names no section.
    return optional.length > 0 && exact(value, ["version", "seq", "type", "candidate", ...optional]) &&
        boundedText(value.candidate, MAX_VOICE_CANDIDATE_BYTES) && !value.candidate.includes("://") &&
        (!optional.includes("sdp_mid") || boundedText(value.sdp_mid, MAX_SDP_MID_BYTES)) &&
        (!optional.includes("sdp_mline_index") || integer(value.sdp_mline_index, 0, MAX_VOICE_SLOTS));
}

function validResume(value: Record<string, unknown>): boolean {
    return typeof value.takeover === "boolean" && (value.resume === false || !value.takeover && matches(value.resume, tokenPattern));
}

/** The `join` for one picture, or undefined for a message that is as in version 1. */
function validInV2(value: Record<string, unknown>, from: keyof VoiceSignals): boolean | undefined {
    if (from === "client" && value.type === "join" && Object.prototype.hasOwnProperty.call(value, "source")) {
        return exact(value, ["version", "seq", "type", "channel_id", "source", "seat", "takeover", "resume"]) &&
            matches(value.channel_id, channelPattern) && (value.source === "camera" || value.source === "screen") &&
            (value.seat === "send" || value.seat === "watch") && validResume(value);
    }
    if (from === "gateway" && value.type === "participants") {
        if (!exact(value, ["version", "seq", "type", "set", "left"]) || !Array.isArray(value.set)) return false;
        const entries: unknown[] = value.set;
        const keys = ["member", "muted", "deafened", "slot", "camera", "screen"];
        if (!entries.every(entry => exact(entry, keys) && typeof entry.camera === "boolean" && typeof entry.screen === "boolean")) return false;
        const shown = entries as VoiceParticipantV2[];
        return shown.filter(entry => entry.camera).length <= 1 && shown.filter(entry => entry.screen).length <= 1 &&
            validParticipants(shown.map(({ member, muted, deafened, slot }) => ({ member, muted, deafened, slot })), value.left);
    }
    if (from === "gateway" && value.type === "closed" && value.reason === "lost") return exact(value, ["version", "seq", "type", "reason"]);
    return undefined;
}

function validBody(value: Record<string, unknown>, from: keyof VoiceSignals, checked: boolean): boolean {
    const fields = (...keys: string[]) => exact(value, ["version", "seq", "type", ...keys]);
    if (typeof value.type !== "string") return false;
    switch (`${from} ${value.type}`) {
        case "client join":
            return fields("channel_id", "seat", "muted", "deafened", "takeover", "resume") && matches(value.channel_id, channelPattern) &&
                (value.seat === "listen" || value.seat === "publish") &&
                typeof value.muted === "boolean" && typeof value.deafened === "boolean" && validResume(value);
        case "client offer":
        case "gateway answer":
            return fields("sdp") && boundedText(value.sdp, MAX_VOICE_SDP_BYTES);
        case "client candidate":
        case "gateway candidate":
            return validCandidate(value);
        case "client mute":
            return fields("muted") && typeof value.muted === "boolean";
        case "client deafen":
            return fields("deafened") && typeof value.deafened === "boolean";
        case "client renew":
        case "client leave":
            return fields();
        case "gateway ready":
            return fields("expires_in_ms", "resumed", "resume_token", "turn") && typeof value.resumed === "boolean" && matches(value.resume_token, tokenPattern) &&
                integer(value.expires_in_ms, 1, MAX_LEASE_MS) && validTurn(value.turn, value.expires_in_ms, checked);
        case "gateway participants":
            return fields("set", "left") && validParticipants(value.set, value.left);
        case "gateway speaking":
            return fields("members") && uniqueList(value.members, 0, MAX_VOICE_SLOTS, validMember);
        case "gateway stage":
            return fields("hands", "invited") && uniqueList(value.hands, 0, MAX_VOICE_PARTICIPANTS, validMember) &&
                uniqueList(value.invited, 0, MAX_VOICE_PARTICIPANTS, validMember) &&
                new Set([...value.hands, ...value.invited]).size === value.hands.length + value.invited.length;
        case "gateway closed":
            return fields("reason") && closedReasons.some(reason => reason === value.reason);
        default:
            return false;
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

function jsonValueEnd(value: string, start: number, depth: number): number {
    const first = value[start];
    if (first === '"') return stringEnd(value, start);
    if ((first === "{" || first === "[") && depth === MAX_DEPTH) invalid();
    if (first === "{") return jsonObjectEnd(value, start, depth + 1);
    if (first === "[") return jsonArrayEnd(value, start, depth + 1);
    let index = start;
    while (index < value.length && !/[,\]}\s]/.test(value[index])) index += 1;
    // JSON.parse reads 1.0 and 1e0 as 1. The gateway does not, so check the text.
    if (!/^(true|false|null|-?(0|[1-9][0-9]*))$/.test(value.slice(start, index))) invalid();
    return index;
}

function jsonObjectEnd(value: string, start: number, depth: number): number {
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
        index = whitespace(value, jsonValueEnd(value, whitespace(value, index + 1), depth));
        if (value[index] === "}") return index + 1;
        if (value[index] !== ",") invalid();
        index = whitespace(value, index + 1);
    }
    invalid();
}

function jsonArrayEnd(value: string, start: number, depth: number): number {
    let index = whitespace(value, start + 1);
    if (value[index] === "]") return index + 1;
    while (index < value.length) {
        index = whitespace(value, jsonValueEnd(value, index, depth));
        if (value[index] === "]") return index + 1;
        if (value[index] !== ",") invalid();
        index = whitespace(value, index + 1);
    }
    invalid();
}

/**
 * Decode one text frame. `from` is the sender and `seq` the next number expected
 * from it: 1 for its first frame, then one more each time. Close the connection
 * on any error. `checked` is for the page, whose frames come from the main process.
 */
export function parseVoiceSignalJson<From extends keyof VoiceSignals>(value: unknown, from: From, seq: number, checked = false): VoiceSignals[From] {
    return parse(value, from, seq, 1, checked) as unknown as VoiceSignals[From];
}

/** The same for a connection whose `join` has version 2. */
export function parseVoiceSignalV2Json<From extends keyof VoiceSignalsV2>(value: unknown, from: From, seq: number, checked = false): VoiceSignalsV2[From] {
    return parse(value, from, seq, 2, checked) as unknown as VoiceSignalsV2[From];
}

function parse(value: unknown, from: keyof VoiceSignals, seq: number, version: VoiceVersion, checked: boolean): Record<string, unknown> {
    if (typeof value !== "string" || value === "" || !fits(value, MAX_VOICE_SIGNAL_BYTES)) invalid();
    const end = jsonValueEnd(value, whitespace(value, 0), 0);
    if (whitespace(value, end) !== value.length) invalid();
    let parsed: unknown;
    // The gateway has no negative zero.
    try { parsed = JSON.parse(value, (_, item: unknown) => item === 0 ? 0 : item); } catch { invalid(); }
    if (!record(parsed) || parsed.version !== version || !integer(seq, 1, Number.MAX_SAFE_INTEGER) ||
        parsed.seq !== seq || !((version === 2 ? validInV2(parsed, from) : undefined) ?? validBody(parsed, from, checked))) invalid();
    return parsed;
}
