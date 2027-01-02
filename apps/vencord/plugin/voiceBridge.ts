// Carries voice signaling between the page and the main process, which has the
// socket and the bearer. Vencord's native helpers only answer requests, so the
// page keeps one open and gets every frame that arrived meanwhile, in order.
//
// Both directions pass the strict decoder here. What the page sends must also
// belong to the call that the member started, and may name only relay addresses.
import type { Removal } from "./chat";
import { parseVoiceSignalJson, parseVoiceSignalV2Json, type PictureSeat, type PictureSource, type VoiceSeat, type VoiceSignals, type VoiceSignalsV2, type VoiceVersion } from "./voiceSignal.ts";
import type { TurnCheck } from "./voiceTurn";

export interface VoiceSocket {
    send(text: string): void;
    close(): void;
}

export interface VoiceSocketHandlers {
    message(text: string): void;
    /** `status` is the HTTP status of a refused upgrade. With 401 the host may say why the member is out. */
    close(status?: number, removal?: Removal): void;
}

/** `closed` comes with the last frames of a socket, and `over` if the whole call has ended. */
export interface VoiceNews {
    frames: string[];
    closed?: true;
    status?: number;
    /** With 401, if the host said why the member is out. */
    removal?: Removal;
    over?: true;
}

const MAX_WAITING_FRAMES = 256;
const MAX_WAITING_BYTES = 1024 * 1024;
const ANSWER_MS = 5000;
/** A page that stops asking is gone. */
const PAGE_MS = 15_000;
/** No decoder accepts it, so the page ends the call as `protocol` instead of trying again. */
const REFUSED = "";

// Chromium writes the member's own address into a relay candidate only if it may
// use other kinds too. Otherwise it writes zeros. The whole text counts, so that
// nothing in it can hide another kind, address or line.
function relayOnly(candidate: string) {
    const more = /^candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ relay(?: raddr (?:0\.0\.0\.0|::) rport \d+)?((?: \S+ \S+)*)$/i.exec(candidate)?.[1];
    return more !== undefined && !/ (?:typ|raddr) /i.test(more);
}

type Sent = VoiceSignals["client"] | VoiceSignalsV2["client"];
type Received = VoiceSignals["gateway"] | VoiceSignalsV2["gateway"];

/** What the connection of a camera or screen carries. The decoder cannot know that it is one. */
const ofPictures = new Set<string>(["join", "offer", "candidate", "renew", "leave", "ready", "answer", "closed"]);

function hidesAddresses(signal: Sent) {
    if (signal.type === "candidate") return relayOnly(signal.candidate);
    return signal.type !== "offer" || signal.sdp.split(/[\r\n]+/).every(line => !/^\s*a=candidate:/i.test(line) || relayOnly(line.slice(2)));
}

/** One call, or with a `source` one camera or screen: a room, a seat and one socket after another. */
export function createVoiceLine(
    channelId: string, seat: VoiceSeat | PictureSeat, open: (handlers: VoiceSocketHandlers) => VoiceSocket, checkTurn: TurnCheck,
    version: VoiceVersion = 1, source?: PictureSource
) {
    const parse = version === 2 ? parseVoiceSignalV2Json : parseVoiceSignalJson;
    let over = false;
    // The member clicked once, so only the first join may take the seat of another device.
    let takeover = true;
    let resumeToken: string | undefined;
    // In a stage the member is in the audience, until the host has let them speak. Then
    // one join may ask for the seat that speaks, and only that seat can be resumed.
    let permitted = false, speaks = false;
    let bridge: ReturnType<typeof connect> | undefined;

    function joins(signal: Sent & { type: "join"; }) {
        const speaking = signal.seat === "publish" && seat === "listen" && (signal.resume === false ? permitted : speaks);
        const right = signal.channel_id === channelId && (signal.seat === seat || speaking) && ("source" in signal ? signal.source : undefined) === source &&
            (!signal.takeover || takeover || speaking) && (signal.resume === false || signal.resume === resumeToken);
        takeover = permitted = false;
        speaks = speaking;
        return right;
    }

    function connect() {
        let frames: string[] = [];
        let bytes = 0, passed = 0;
        // What waits for the check of a `ready`, which is the first of them.
        let held: { text: string; signal: Received; checking?: true; }[] = [];
        let end: Omit<VoiceNews, "frames"> | undefined;
        let waiting: ((news: VoiceNews) => void) | undefined;
        let timer = setTimeout(() => finish(), PAGE_MS);
        let socket: VoiceSocket | undefined;
        let sent = 0, received = 0;
        let seated = false;

        function answer() {
            if (!waiting) return;
            clearTimeout(timer);
            const resolve = waiting;
            waiting = undefined;
            const news = { frames, ...end, ...over && { over } };
            frames = [];
            bytes = held.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0);
            if (!end) timer = setTimeout(() => finish(), PAGE_MS);
            resolve(news);
        }
        function finish(status?: number, removal?: Removal) {
            if (end) return;
            end = { closed: true, ...status !== undefined && { status }, ...removal && { removal } };
            held = [];
            clearTimeout(timer);
            socket?.close();
            answer();
        }
        function refuse() {
            if (end) return;
            frames.push(REFUSED);
            finish();
        }
        function pass(text: string) {
            passed += 1;
            frames.push(text);
        }
        // In order, and a `ready` only with the TURN addresses that passed the check.
        function passHeld() {
            for (let next = held[0]; next && !next.checking; next = held[0]) {
                if (next.signal.type === "ready") {
                    next.checking = true;
                    void checkReady(next, next.signal);
                    break;
                }
                held.shift();
                pass(next.text);
            }
            if (frames.length) answer();
        }
        async function checkReady(mine: typeof held[0], ready: Received & { type: "ready"; }) {
            const start = Date.now();
            const urls = await checkTurn(ready.turn.urls).catch(() => []);
            // The call may have ended meanwhile.
            if (held[0] !== mine) return;
            if (!urls.length) return finish();
            const left = (ms: number) => Math.max(1, ms - (Date.now() - start));
            held.shift();
            pass(JSON.stringify({
                ...ready, expires_in_ms: left(ready.expires_in_ms), turn: { ...ready.turn, urls, expires_in_ms: left(ready.turn.expires_in_ms) }
            }));
            passHeld();
        }

        try {
            const opened = open({
                message(text) {
                    if (end) return;
                    const size = Buffer.byteLength(text);
                    if (frames.length + held.length >= MAX_WAITING_FRAMES || bytes + size > MAX_WAITING_BYTES) return finish();
                    let signal: Received;
                    try {
                        signal = parse(text, "gateway", received += 1);
                        if (source && !ofPictures.has(signal.type)) return refuse();
                        if (signal.type === "ready") {
                            seated = true;
                            resumeToken = signal.resume_token;
                        } else if (signal.type === "closed") seated = false;
                    } catch {
                        return refuse();
                    }
                    bytes += size;
                    if (signal.type === "closed" && held.length) {
                        // The end waits for nothing. It takes the number of the first one that it overtakes.
                        held = [];
                        pass(JSON.stringify({ ...signal, seq: passed + 1 }));
                        return answer();
                    }
                    held.push({ text, signal });
                    passHeld();
                },
                close: finish
            });
            // It may have ended while it opened.
            if (end) opened.close();
            else socket = opened;
        } catch {
            finish();
        }

        return {
            next(): Promise<VoiceNews> {
                if (waiting) throw new Error("Already waiting for voice signaling");
                return new Promise(resolve => {
                    waiting = resolve;
                    if (frames.length || end) return answer();
                    clearTimeout(timer);
                    timer = setTimeout(answer, ANSWER_MS);
                });
            },
            send(text: string) {
                if (end) return;
                let signal: Sent;
                try {
                    signal = parse(text, "client", sent += 1);
                } catch {
                    return refuse();
                }
                if ((sent === 1) !== (signal.type === "join") || signal.type === "join" && !joins(signal) ||
                    source && !ofPictures.has(signal.type) || !hidesAddresses(signal)) return refuse();
                if (signal.type === "leave") seated = false;
                socket?.send(text);
            },
            /** With `leaving` the host need not hold the seat. */
            close(leaving = false) {
                if (leaving && seated && !end) socket?.send(JSON.stringify({ version, seq: sent + 1, type: "leave" }));
                finish();
            }
        };
    }

    return {
        connect() {
            if (over) return;
            bridge?.close();
            bridge = connect();
        },
        next: (): Promise<VoiceNews> => bridge?.next() ?? Promise.resolve({ frames: [], closed: true, ...over && { over } }),
        send(text: string) { bridge?.send(text); },
        disconnect() { bridge?.close(); },
        /** The host has let this member speak in the stage. Only for a line that began in the audience. */
        permit() { permitted = true; },
        /** Ends the call for good, also if the page asks for another socket. */
        stop() {
            if (over) return;
            over = true;
            bridge?.close(true);
        }
    };
}

export type VoiceLine = ReturnType<typeof createVoiceLine>;
