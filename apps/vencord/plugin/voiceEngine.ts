// One voice call, as docs/voice-chat.md defines it. It belongs to no view, so it
// goes on while the member looks at something else. This file imports nothing:
// the socket, its strict decoder, the microphone and the speakers come from the
// caller, so the voice harness and the tests run the same code as the plugin.

/** Receive slots in every offer. */
const SLOTS = 16;
const MAX_MEMBERS = 64;
const ANSWER_MS = 10_000;
/** The gateway holds a seat this long after its socket dropped. */
const HOLD_MS = 10_000;
/** The SFU gives up on a client that has not connected by then. */
const CONNECT_MS = 20_000;
const DISCONNECTED_MS = 2000;
const OFFER_GAP_MS = 6000;
const RENEW_GAP_MS = 15_000;
const STEADY_MS = 60_000;
const MAX_RETRIES = 10;
const MAX_CANDIDATES = 32;
const MAX_BITRATE = 64_000;
/** Waits before each try to get the seat back. The first is random, so a restarted host is not hit by everyone at once. */
const RESUME_MS = [0, 300, 1200, 2700];

export type VoiceSeat = "listen" | "publish";
export type VoiceClosedReason =
    "leave" | "session" | "denied" | "expired" | "authority" | "full" | "replaced" | "unavailable" | "protocol";

export interface VoiceParticipant {
    member: string;
    muted: boolean;
    deafened: boolean;
    slot: number | null;
}

interface VoiceTurn {
    urls: string[];
    username: string;
    credential: string;
}

/** What the gateway sends, after the decoder has checked it. */
export type VoiceSignal =
    | { type: "ready"; expires_in_ms: number; resumed: boolean; turn: VoiceTurn; }
    | { type: "answer"; sdp: string; }
    | { type: "candidate"; candidate: string; sdp_mid?: string; sdp_mline_index?: number; }
    | { type: "participants"; set: VoiceParticipant[]; left: string[]; }
    | { type: "speaking"; members: string[]; }
    | { type: "closed"; reason: VoiceClosedReason; };

export interface VoiceWire {
    send(text: string): void;
    close(): void;
}

export interface VoiceWireHandlers {
    message(text: string): void;
    /** `status` is the HTTP status of a refused upgrade. */
    close(status?: number): void;
}

export interface VoicePlayback {
    setSilent(silent: boolean): void;
    stop(): void;
}

export interface VoiceDevices {
    /** Checks one frame strictly and throws on any fault. `seq` is the number it must have. */
    decode(text: string, seq: number): VoiceSignal;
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

type Timer = "answer" | "lease" | "renew" | "resume" | "hold" | "connect" | "disconnected" | "restart" | "steady" | "retry";

interface Link {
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

interface Call {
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
    restart: boolean;
    turn?: VoiceTurn;
    /** The next `participants` is the whole room, not a change. */
    wholeRoom: boolean;
    resumes: number;
    /** Counts the choices of a microphone. Only the last one is used. */
    choice: number;
    /** Candidates that came before the answer they belong to. */
    early: RTCIceCandidateInit[];
}

export function createVoiceEngine(devices: VoiceDevices, changed: (snapshot: VoiceSnapshot) => void) {
    let call: Call | undefined;
    let phase: VoicePhase = "idle";
    let place: { channelId: string; seat: VoiceSeat; } | undefined;
    let muted = false;
    let deafened = false;
    let told = { muted, deafened };
    let participants = new Map<string, VoiceParticipant>();
    let speaking = new Set<string>();
    let ended: VoiceEnd | undefined;
    let error: unknown;
    let retries = 0;
    let authorityRetried = false;
    const timers = new Map<Timer, ReturnType<typeof setTimeout>>();

    function snapshot(): VoiceSnapshot {
        return {
            phase, muted, deafened, participants, speaking, ended, error,
            channelId: place?.channelId, seat: place?.seat,
            microphone: call?.stream?.getTracks().some(track => track.readyState === "live") ?? false
        };
    }
    const notify = () => changed(snapshot());

    function clear(...names: Timer[]) {
        for (const name of names) {
            clearTimeout(timers.get(name));
            timers.delete(name);
        }
    }
    function after(name: Timer, ms: number, run: () => void) {
        clear(name);
        timers.set(name, setTimeout(() => {
            timers.delete(name);
            run();
        }, ms));
    }

    // Capture and media stop before anything else, whatever ended the call and
    // whatever fails afterwards. Only then is the host told.
    function release(leaving = false) {
        const old = call;
        call = undefined;
        clear(...timers.keys());
        if (!old) return;
        for (const track of old.stream?.getTracks() ?? []) track.stop();
        old.peer?.close();
        for (const playback of old.playbacks) playback.stop();
        if (leaving && old.link?.ready && !old.link.closed) send(old.link, "leave");
        drop(old.link);
        participants = new Map();
        speaking = new Set();
    }
    function drop(link: Link | undefined) {
        if (!link || link.closed) return;
        link.closed = true;
        try { link.wire?.close(); } catch { /* It is gone already. */ }
    }

    function finish(reason: VoiceEnd, cause?: unknown) {
        release();
        ended = reason;
        error = cause;
        const wait = retryDelay(reason);
        if (wait === undefined || !place) {
            phase = "idle";
            place = undefined;
        } else {
            phase = "waiting";
            const { channelId, seat } = place;
            after("retry", wait, () => void begin(channelId, seat, false));
        }
        notify();
    }

    function retryDelay(reason: VoiceEnd): number | undefined {
        if (reason === "authority" && !authorityRetried) {
            authorityRetried = true;
            return 500 + devices.random() * 2500;
        }
        if (reason !== "unavailable" && reason !== "expired" || retries >= MAX_RETRIES) return undefined;
        const delay = Math.min(1000 * 2 ** retries, 30_000);
        retries += 1;
        return delay + devices.random() * delay / 2;
    }

    async function begin(channelId: string, seat: VoiceSeat, takeover: boolean) {
        release();
        const current: Call = call = {
            channelId, seat, playbacks: [], offering: false, applying: false, unanswered: false, answered: false, offeredAt: -Infinity, renewedAt: -Infinity,
            restart: false, wholeRoom: true, resumes: 0, choice: 0, early: []
        };
        phase = "joining";
        notify();
        // Only a click opens the microphone right away. An automatic retry waits
        // until the host has agreed, see connect(). Whoever was told may also have
        // left meanwhile.
        if (call !== current || takeover && !await openMicrophone(current)) return;
        open(current, false, takeover);
    }

    // False if the call is over, with nothing left open.
    async function openMicrophone(current: Call) {
        if (current.seat !== "publish" || current.stream) return true;
        let stream: MediaStream;
        try {
            stream = await devices.capture();
        } catch (cause) {
            if (call === current) finish("microphone", cause);
            return false;
        }
        // The member may have left while the system asked for permission.
        if (call !== current) {
            for (const track of stream.getTracks()) track.stop();
            return false;
        }
        hold(current, stream);
        notify();
        return call === current;
    }

    function hold(current: Call, stream: MediaStream) {
        current.stream = stream;
        applyControls();
        for (const track of stream.getAudioTracks()) {
            // Fires when the device goes away, never for our own stop().
            track.addEventListener("ended", () => {
                if (call === current && current.stream === stream) void changeMicrophone();
            });
        }
    }

    // For another device, or the next one when the current one went away. If that
    // fails, a microphone that still works stays, and otherwise the call goes on
    // without one.
    async function changeMicrophone() {
        const current = call;
        if (!current || current.seat !== "publish" || !current.stream) return;
        const mine = current.choice += 1;
        let stream: MediaStream | undefined;
        try {
            stream = await devices.capture();
            if (call !== current || current.choice !== mine) {
                for (const track of stream.getTracks()) track.stop();
                return;
            }
            const old = current.stream;
            hold(current, stream);
            for (const track of old.getTracks()) track.stop();
            error = undefined;
            await current.peer?.getTransceivers()[0]?.sender.replaceTrack(stream.getAudioTracks()[0]);
        } catch (cause) {
            // An open microphone that sends nowhere would only mislead.
            for (const track of stream?.getTracks() ?? []) track.stop();
            if (call !== current || current.choice !== mine) return;
            error = cause;
        }
        if (call === current) notify();
    }

    function open(current: Call, resume: boolean, takeover: boolean) {
        const link: Link = current.link = {
            sent: 0, received: 0, ready: false, resume, closed: false, readyAt: 0, fail: () => { if (active()) lost(current, link); }
        };
        const active = () => call === current && current.link === link && !link.closed;
        after("answer", ANSWER_MS, () => lost(current, link));
        try {
            const wire = devices.connect({
                message(text) { if (active()) receive(current, link, text); },
                close(status) { if (active()) lost(current, link, status); }
            });
            if (!active()) return wire.close();
            link.wire = wire;
            told = { muted, deafened };
            send(link, "join", { channel_id: current.channelId, seat: current.seat, muted, deafened, takeover, resume });
        } catch {
            if (active()) lost(current, link);
        }
    }

    function send(link: Link, type: string, body: object = {}) {
        link.sent += 1;
        try {
            link.wire?.send(JSON.stringify({ version: 1, seq: link.sent, type, ...body }));
        } catch {
            queueMicrotask(link.fail);
        }
    }

    // The socket ended without a `closed` message.
    function lost(current: Call, link: Link, status?: number) {
        drop(link);
        clear("answer");
        if (status === 401) return finish("session");
        if (status === 403) return finish("denied");
        if (!current.answered) return finish("unavailable");
        // The gateway forgets an offer without an answer, so this connection must offer again.
        if (current.offering) current.unanswered = true;
        current.offering = false;
        // A host that resumes and drops again at once must not get a flood of sockets.
        if (link.ready && devices.now() - link.readyAt >= HOLD_MS) current.resumes = 0;
        if (!timers.has("hold")) {
            // Audio goes on meanwhile. The seat and the lease stay valid at the host.
            after("hold", HOLD_MS, () => finish("unavailable"));
        }
        clear("renew", "steady", "restart");
        phase = "reconnecting";
        const base = RESUME_MS[Math.min(current.resumes, RESUME_MS.length - 1)];
        const wait = current.resumes === 0 ? devices.random() * 500 : base * (0.5 + devices.random());
        current.resumes += 1;
        after("resume", wait, () => open(current, true, false));
        notify();
    }

    function receive(current: Call, link: Link, text: string) {
        try {
            const signal = devices.decode(text, link.received += 1);
            if (signal.type === "closed") return finish(signal.reason);
            if (!link.ready && signal.type !== "ready") throw new Error("Expected ready");
            switch (signal.type) {
                case "ready":
                    return ready(current, link, signal);
                case "answer": {
                    if (!current.offering || !current.peer) throw new Error("Unexpected answer");
                    return void answer(current, link, signal.sdp);
                }
                case "candidate": {
                    const { candidate, sdp_mid: sdpMid, sdp_mline_index: sdpMLineIndex } = signal;
                    if (current.answered && !current.offering && !current.applying) {
                        current.peer?.addIceCandidate({ candidate, sdpMid, sdpMLineIndex }).catch(() => {});
                    } else if (current.early.push({ candidate, sdpMid, sdpMLineIndex }) > MAX_CANDIDATES) throw new Error("Too many candidates");
                    return;
                }
                case "participants": {
                    const next = current.wholeRoom ? new Map<string, VoiceParticipant>() : new Map(participants);
                    current.wholeRoom = false;
                    for (const member of signal.left) next.delete(member);
                    for (const entry of signal.set) next.set(entry.member, entry);
                    const slots = [...next.values()].flatMap(({ slot }) => slot === null ? [] : [slot]);
                    // Otherwise one voice could play under two names, or a list grow without end.
                    if (next.size > MAX_MEMBERS || new Set(slots).size !== slots.length) throw new Error("Impossible room");
                    participants = next;
                    applyControls();
                    return notify();
                }
                case "speaking":
                    speaking = new Set(signal.members);
                    return notify();
            }
        } catch {
            finish("protocol");
        }
    }

    function ready(current: Call, link: Link, { expires_in_ms: expires, turn, resumed }: { expires_in_ms: number; turn: VoiceTurn; resumed: boolean; }) {
        const first = !link.ready;
        // Only the first `ready` of a connection can bring a new seat, and only a resume can keep one.
        if (first ? resumed && !link.resume : !resumed) throw new Error("Unexpected seat");
        link.ready = true;
        if (first) link.readyAt = devices.now();
        current.turn = turn;
        // Counted from now on this side, so a wrong clock does not matter.
        after("lease", expires, () => finish("expired"));
        const now = devices.now();
        const half = now + expires / 2;
        after("renew", Math.max(half, current.renewedAt + RENEW_GAP_MS) - now, () => renew(current, link));
        if (!first) return;
        clear("answer", "hold", "resume");
        after("steady", STEADY_MS, () => {
            retries = 0;
            authorityRetried = false;
        });
        syncControls(link);
        if (resumed) {
            current.wholeRoom = true;
            // The first offer after a resume needs no gap.
            current.offeredAt = -Infinity;
            phase = current.peer?.connectionState === "connected" ? "connected" : "reconnecting";
            if (current.restart || current.unanswered || current.peer?.connectionState !== "connected") restartIce(current);
            return notify();
        }
        connect(current).catch(cause => { if (call === current) finish("unavailable", cause); });
    }

    function renew(current: Call, link: Link) {
        current.renewedAt = devices.now();
        send(link, "renew");
        // No answer means that the host could not decide. Ask again until the lease ends.
        after("renew", RENEW_GAP_MS, () => renew(current, link));
    }

    function servers({ urls, username, credential }: VoiceTurn): RTCConfiguration {
        return { iceServers: [{ urls, username, credential }], iceTransportPolicy: "relay", bundlePolicy: "max-bundle" };
    }

    // A new seat needs a new connection. A microphone that is already open stays open.
    async function connect(current: Call) {
        if (!await openMicrophone(current)) return;
        const { link } = current;
        // The socket may have been lost meanwhile. That has its own way on.
        if (!link || link.closed) return;
        current.peer?.close();
        for (const playback of current.playbacks.splice(0)) playback.stop();
        current.answered = current.offering = current.applying = current.unanswered = current.restart = false;
        current.wholeRoom = true;
        current.early = [];
        participants = new Map();
        speaking = new Set();
        const peer = current.peer = devices.peer(servers(current.turn!));
        const active = () => call === current && current.peer === peer;
        const [track] = current.stream?.getAudioTracks() ?? [];
        if (track) peer.addTransceiver(track, { direction: "sendonly", sendEncodings: [{ maxBitrate: MAX_BITRATE }] });
        else peer.addTransceiver("audio", { direction: "inactive" });
        for (let slot = 0; slot < SLOTS; slot += 1) {
            const { receiver } = peer.addTransceiver("audio", { direction: "recvonly" });
            current.playbacks.push(devices.play(receiver.track));
        }
        applyControls();
        peer.onconnectionstatechange = () => { if (active()) mediaChanged(current, peer); };
        after("connect", CONNECT_MS, () => finish("unavailable"));
        notify();
        if (active()) await offer(current, peer);
    }

    async function offer(current: Call, peer: RTCPeerConnection, options?: RTCOfferOptions) {
        const { link } = current;
        const active = () => call === current && current.peer === peer && current.link === link && !link?.closed;
        if (!link) return;
        current.offering = true;
        current.offeredAt = devices.now();
        const waiting: RTCIceCandidate[] = [];
        let offered = false;
        let count = 0;
        const tell = ({ candidate, sdpMid, sdpMLineIndex }: RTCIceCandidate) => {
            if (!candidate || count >= MAX_CANDIDATES || sdpMid === null && sdpMLineIndex === null) return;
            count += 1;
            send(link, "candidate", {
                candidate, ...sdpMid !== null && { sdp_mid: sdpMid }, ...sdpMLineIndex !== null && { sdp_mline_index: sdpMLineIndex }
            });
        };
        peer.onicecandidate = ({ candidate }) => {
            if (!candidate || !active()) return;
            if (offered) tell(candidate);
            else waiting.push(candidate);
        };
        const description = await peer.createOffer(options);
        if (!active()) return;
        await peer.setLocalDescription(description);
        if (!active()) return;
        send(link, "offer", { sdp: description.sdp ?? "" });
        offered = true;
        for (const candidate of waiting) tell(candidate);
        after("answer", ANSWER_MS, () => lost(current, link));
    }

    async function answer(current: Call, link: Link, sdp: string) {
        const { peer } = current;
        clear("answer");
        current.offering = false;
        current.applying = true;
        try {
            await peer!.setRemoteDescription({ type: "answer", sdp });
        } catch (cause) {
            if (call === current && current.peer === peer) finish("unavailable", cause);
            return;
        }
        if (call !== current || current.peer !== peer) return;
        current.applying = false;
        current.answered = true;
        for (const candidate of current.early.splice(0)) peer!.addIceCandidate(candidate).catch(() => {});
        // The network may have changed again while this answer was on its way.
        if (current.restart && current.link === link) restartIce(current);
    }

    function mediaChanged(current: Call, peer: RTCPeerConnection) {
        const state = peer.connectionState;
        if (state === "connected") {
            // It healed by itself, so a restart that was still waiting is not needed.
            clear("connect", "disconnected", "restart");
            current.restart = false;
            if (current.link?.ready && !current.link.closed) phase = "connected";
            return notify();
        }
        if (state === "disconnected") after("disconnected", DISCONNECTED_MS, () => networkChanged());
        if (state === "failed") networkChanged();
        if (state === "disconnected" || state === "failed") {
            phase = "reconnecting";
            notify();
        }
    }

    function networkChanged() {
        if (!call?.answered) return;
        call.restart = true;
        restartIce(call);
    }

    // Goes out as soon as the socket is ready, the last answer is in and the gap has passed.
    function restartIce(current: Call) {
        current.restart = true;
        const { peer, link, turn } = current;
        if (!peer || !turn || !link?.ready || link.closed || current.offering || current.applying) return;
        const wait = current.offeredAt + OFFER_GAP_MS - devices.now();
        if (wait > 0) return after("restart", wait, () => restartIce(current));
        clear("restart", "disconnected");
        current.restart = current.unanswered = false;
        // A connection that is still up keeps carrying the call whatever comes of the restart.
        if (peer.connectionState !== "connected") after("connect", CONNECT_MS, () => finish("unavailable"));
        try {
            peer.setConfiguration(servers(turn));
        } catch (cause) {
            return finish("unavailable", cause);
        }
        offer(current, peer, { iceRestart: true }).catch(cause => { if (call === current) finish("unavailable", cause); });
    }

    // A slot plays only while someone holds it, so nobody is heard under another name.
    function applyControls() {
        for (const track of call?.stream?.getAudioTracks() ?? []) track.enabled = !muted && !deafened;
        const held = new Set([...participants.values()].map(entry => entry.slot));
        call?.playbacks.forEach((playback, slot) => playback.setSilent(deafened || !held.has(slot)));
    }
    function syncControls(link: Link | undefined) {
        if (!link?.ready || link.closed) return;
        if (told.muted !== muted) send(link, "mute", { muted });
        if (told.deafened !== deafened) send(link, "deafen", { deafened });
        told = { muted, deafened };
    }
    function control(next: { muted?: boolean; deafened?: boolean; }) {
        muted = next.muted ?? muted;
        deafened = next.deafened ?? deafened;
        applyControls();
        syncControls(call?.link);
        notify();
    }

    function leave(reason?: VoiceEnd) {
        place = undefined;
        release(true);
        phase = "idle";
        ended = reason;
        error = undefined;
        notify();
    }

    return {
        snapshot,
        /** Only for a click by the member. Takes the seat from another device. */
        join(channelId: string, seat: VoiceSeat) {
            if (place) leave();
            place = { channelId, seat };
            retries = 0;
            authorityRetried = false;
            ended = error = undefined;
            return begin(channelId, seat, true);
        },
        setMuted: (value: boolean) => control({ muted: value }),
        setDeafened: (value: boolean) => control({ deafened: value }),
        changeMicrophone,
        networkChanged,
        /** Ends the call for good. A reason is shown to the member. */
        leave
    };
}
