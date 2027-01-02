import { stopVoiceCapture, voicePeerConfiguration, wireVoiceMedia } from "./voiceAudio.ts";
import { createVoiceTimers } from "./voiceEngineTimers.ts";
import { MAX_VOICE_PARTICIPANTS, MAX_VOICE_SLOTS } from "./voiceSignal.ts";
import type { StageState } from "./stageCall";
import type { Call, Link, Participant, Received, VoiceDevices, VoiceEnd, VoicePhase, VoiceSnapshot } from "./voiceEngineTypes";
import type { PictureSeat, VoiceSeat, VoiceVersion } from "./voiceSignal";

const ANSWER_MS = 10_000;
/** The gateway holds a seat this long after its socket dropped. */
const HOLD_MS = 10_000;
/** The SFU gives up on a client that has not connected by then. */
const CONNECT_MS = 20_000;
const DISCONNECTED_MS = 2000;
const OFFER_GAP_MS = 6000;
const RENEW_GAP_MS = 15_000;
const STEADY_MS = 60_000;
/**
 * How long a lost call tries to come back. A host that has restarted gives no seat for its first 95 seconds, see
 * docs/voice-chat.md, "Failure and recovery".
 */
const RETURN_MS = 5 * 60_000;
/** The longest wait between two tries, before its random part. */
const MAX_RETRY_MS = 10_000;
/** How late the last try may start on a busy computer. */
const LATE_MS = 5000;
/** The longest that a seat lasts without another `ready`. */
const SEAT_MS = 60_000;
/** How long the connection of a stopped picture waits for its `leave` to arrive. */
const LEAVE_MS = 500;
const MAX_CANDIDATES = 32;
// Let UDP allocation retry before an early TCP pair can stop Chromium's gathering.
const UDP_RELAY_GRACE_MS = 2000;
/** Waits before each try to get the seat back. The first is random, so a restarted host is not hit by everyone at once. */
const RESUME_MS = [0, 300, 1200, 2700];

/** After these, somebody who spoke in a stage has left it, or something is wrong with one of the two sides. */
const finalForSpeakers = new Set<VoiceEnd>(["leave", "session", "replaced", "protocol", "discord", "unsupported"]);

const isUdpTurn = (url: string) => url.endsWith("?transport=udp");

function isUdpRelay(candidate: RTCIceCandidate & { url?: string | null; }): boolean {
    // Chromium includes the TURN URL on local relay events. The SDP protocol
    // is UDP for both TURN transports because the relay sends UDP to the SFU.
    return candidate.type === "relay" && isUdpTurn(candidate.url ?? "");
}

export function createVoiceEngine(devices: VoiceDevices, changed: (snapshot: VoiceSnapshot) => void) {
    let call: Call | undefined;
    let phase: VoicePhase = "idle";
    const { picture } = devices;
    const returnMs = picture?.returnMs ?? RETURN_MS;
    let place: { channelId: string; seat: VoiceSeat | PictureSeat; version: VoiceVersion; stage?: true; } | undefined;
    let stage: StageState | undefined;
    let moving = false;
    let sentBack: VoiceEnd | undefined;
    let muted = false;
    let deafened = false;
    let told = { muted, deafened };
    let participants = new Map<string, Participant>();
    let speaking = new Set<string>();
    let ended: VoiceEnd | undefined;
    let error: unknown;
    let retries = 0;
    let lostAt: { monotonic: number; wall: number; } | undefined;
    let authorityRetried = false;
    // Whether the member has been in this call already.
    let beenIn = false;
    const { after, clear, has, reset } = createVoiceTimers(() => call);

    function snapshot(): VoiceSnapshot {
        return {
            phase, muted, deafened, participants, speaking, ended, error,
            channelId: place?.channelId, seat: place?.seat, pictures: place?.version === 2 && !place.stage,
            ...place?.stage && { stage: stage ?? { hands: [], invited: [] } }, ...moving && { moving }, ...sentBack && { sentBack },
            returning: beenIn && phase !== "connected" && phase !== "idle",
            microphone: call?.stream?.getTracks().some(track => track.readyState === "live") ?? false
        };
    }
    function notify() {
        beenIn = phase === "connected" || beenIn && phase !== "idle";
        if (phase === "connected" || phase === "idle") moving = false;
        changed(snapshot());
    }

    // Capture and media stop before anything else, whatever ended the call and
    // whatever fails afterwards. Only then is the host told.
    function release(leaving = false) {
        const old = call;
        call = undefined;
        reset();
        if (!old) return;
        stopVoiceCapture(old.stream);
        const says = leaving && old.link?.ready && !old.link.closed;
        // The voice service sees a closed connection at once, and would tell the viewers of a stopped picture that it
        // was lost. Its track has ended already, so nothing is shown meanwhile.
        if (says && old.seat === "send") setTimeout(() => old.peer?.close(), LEAVE_MS);
        else old.peer?.close();
        for (const playback of old.playbacks) playback.stop();
        if (says) send(old.link!, "leave");
        drop(old.link);
        participants = new Map();
        speaking = new Set();
        stage = undefined;
    }
    function drop(link: Link | undefined) {
        if (!link || link.closed) return;
        link.closed = true;
        link.abort.abort();
        try { link.wire?.close(); } catch { /* It is gone already. */ }
    }

    function finish(reason: VoiceEnd, cause?: unknown) {
        // A computer that slept in a call hears of the loss only now.
        if (call && slept(call)) lostAt = call.seenAt;
        release();
        // Whatever ends the seat of a speaker, they come back only to the audience, with the microphone closed.
        if (place?.stage && place.seat === "publish" && !finalForSpeakers.has(reason)) {
            place = { ...place, seat: "listen" };
            sentBack = reason;
            if (reason !== "unavailable" && reason !== "expired") return sitDown(place, cause);
        }
        ended = reason;
        error = cause;
        moving = false;
        const wait = retryDelay(reason);
        if (wait === undefined || !place) {
            phase = "idle";
            place = undefined;
        } else {
            phase = "waiting";
            const again = place;
            const from = lostAt ?? clocks();
            after(undefined, "retry", wait, () => {
                // The computer may have slept during the wait, and the microphone must not open long after the loss.
                if (lostFor(from) > returnMs + LATE_MS) finish(reason, cause);
                else void begin(again, false);
            });
        }
        notify();
    }

    // The seat is gone, and the host gives the other one at once.
    function sitDown(audience: NonNullable<typeof place>, cause?: unknown) {
        phase = "waiting";
        moving = true;
        ended = undefined;
        error = cause;
        // Not everybody in the same moment, if a right was taken from many.
        after(undefined, "retry", 100 + devices.random() * 400, () => void begin(audience, false));
        notify();
    }

    const clocks = () => ({ monotonic: devices.now(), wall: Date.now() });
    // The first clock may stand still while the computer sleeps.
    const lostFor = (at: ReturnType<typeof clocks>) => Math.max(devices.now() - at.monotonic, Date.now() - at.wall);

    /** A seat ends within a minute of its last `ready`, so this one was lost long ago. A camera must not wait for that any longer. */
    const slept = ({ seenAt }: Call) => !!seenAt && lostFor(seenAt) > (picture ? SEAT_MS : RETURN_MS);

    function retryDelay(reason: VoiceEnd): number | undefined {
        if (reason === "authority" && !authorityRetried) {
            authorityRetried = true;
            return 500 + devices.random() * 2500;
        }
        if (reason !== "unavailable" && reason !== "expired") return undefined;
        lostAt ??= clocks();
        // Nobody expects a call back hours later.
        const left = returnMs - lostFor(lostAt);
        if (left <= 0) return undefined;
        // A restart loses every call in the same moment, so the longest wait is three times the shortest.
        const delay = Math.min(2000 * 2 ** retries, MAX_RETRY_MS) * (0.5 + devices.random());
        retries += 1;
        return Math.min(delay, left);
    }

    async function begin({ channelId, seat, version }: NonNullable<typeof place>, takeover: boolean) {
        release();
        const current: Call = call = {
            channelId, seat, version, playbacks: [], offering: false, applying: false, unanswered: false, answered: false, offeredAt: -Infinity, renewedAt: -Infinity,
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
            stopVoiceCapture(stream);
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
                stopVoiceCapture(stream);
                return;
            }
            const old = current.stream;
            hold(current, stream);
            stopVoiceCapture(old);
            error = undefined;
            await current.peer?.getTransceivers()[0]?.sender.replaceTrack(stream.getAudioTracks()[0]);
        } catch (cause) {
            // An open microphone that sends nowhere would only mislead.
            stopVoiceCapture(stream);
            if (call !== current || current.choice !== mine) return;
            error = cause;
        }
        if (call === current) notify();
    }

    function open(current: Call, resume: boolean, takeover: boolean) {
        if (call !== current) return;
        const link: Link = current.link = {
            version: current.version, abort: new AbortController(), sent: 0, received: 0, ready: false, resume, closed: false, readyAt: 0, fail: () => { if (active()) lost(current, link); }
        };
        const active = () => call === current && current.link === link && !link.closed;
        after(current, "answer", ANSWER_MS, () => lost(current, link));
        try {
            const wire = devices.connect({
                message(text) { if (active()) receive(current, link, text); },
                close(status) { if (active()) lost(current, link, status); }
            });
            if (!active()) return wire.close();
            link.wire = wire;
            told = { muted, deafened };
            send(link, "join", {
                channel_id: current.channelId, seat: current.seat, ...picture ? { source: picture.source } : { muted, deafened },
                takeover, resume: resume && current.resumeToken || false
            });
        } catch {
            if (active()) lost(current, link);
        }
    }

    function send(link: Link, type: string, body: object = {}) {
        link.sent += 1;
        try {
            link.wire?.send(JSON.stringify({ version: link.version, seq: link.sent, type, ...body }));
        } catch {
            queueMicrotask(link.fail);
        }
    }

    // The socket ended without a `closed` message.
    function lost(current: Call, link: Link, status?: number) {
        if (call !== current || current.link !== link || link.closed) return;
        drop(link);
        clear("answer");
        if (status === 401) return finish("session");
        if (status === 403) return finish("denied");
        // The host has no voice any more.
        if (status === 404) return finish("unsupported");
        if (!current.answered || slept(current)) return finish("unavailable");
        // The gateway forgets an offer without an answer, so this connection must offer again.
        if (current.offering) current.unanswered = true;
        current.offering = false;
        // A host that resumes and drops again at once must not get a flood of sockets.
        if (link.ready && devices.now() - link.readyAt >= HOLD_MS) current.resumes = 0;
        if (!has("hold")) {
            // Audio goes on meanwhile. The seat and the lease stay valid at the host.
            after(current, "hold", HOLD_MS, () => finish("unavailable"));
        }
        clear("renew", "steady", "restart");
        phase = "reconnecting";
        const base = RESUME_MS[Math.min(current.resumes, RESUME_MS.length - 1)];
        const wait = current.resumes === 0 ? devices.random() * 500 : base * (0.5 + devices.random());
        current.resumes += 1;
        after(current, "resume", wait, () => slept(current) ? finish("unavailable") : open(current, true, false));
        notify();
    }

    function receive(current: Call, link: Link, text: string) {
        try {
            const signal = devices.decode(text, link.received += 1, link.version);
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
                    const next = current.wholeRoom ? new Map<string, Participant>() : new Map(participants);
                    current.wholeRoom = false;
                    for (const member of signal.left) next.delete(member);
                    for (const entry of signal.set) next.set(entry.member, entry);
                    const slots = [...next.values()].flatMap(({ slot }) => slot === null ? [] : [slot]);
                    const shown = (["camera", "screen"] as const).map(source => [...next.values()].filter(entry => entry[source]).length);
                    // Otherwise one voice could play under two names, or a list grow without end.
                    if (next.size > MAX_VOICE_PARTICIPANTS || new Set(slots).size !== slots.length || Math.max(...shown) > 1) throw new Error("Impossible room");
                    participants = next;
                    applyControls();
                    return notify();
                }
                case "speaking":
                    speaking = new Set(signal.members);
                    return notify();
                case "stage":
                    if (!place?.stage) throw new Error("This is no stage");
                    stage = { hands: signal.hands, invited: signal.invited };
                    return notify();
            }
        } catch {
            finish("protocol");
        }
    }

    function ready(current: Call, link: Link, { expires_in_ms: expires, turn, resumed, resume_token: resumeToken }: Received & { type: "ready"; }) {
        const first = !link.ready;
        // Only the first `ready` of a connection can bring a new seat, and only a resume can keep one.
        if (first ? resumed && !link.resume : !resumed) throw new Error("Unexpected seat");
        link.ready = true;
        current.seenAt = clocks();
        if (first) link.readyAt = devices.now();
        current.turn = devices.turn?.(turn) ?? turn;
        current.resumeToken = resumeToken;
        // Counted from now on this side, so a wrong clock does not matter.
        after(current, "lease", expires, () => finish("expired"));
        const now = devices.now();
        const half = now + expires / 2;
        after(current, "renew", Math.max(half, current.renewedAt + RENEW_GAP_MS) - now, () => renew(current, link));
        if (!first) return;
        clear("answer", "hold", "resume");
        after(current, "steady", STEADY_MS, () => {
            retries = 0;
            lostAt = undefined;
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
        connect(current).catch(cause => { if (call === current && current.link === link && !link.closed) finish("unavailable", cause); });
    }

    function renew(current: Call, link: Link) {
        current.renewedAt = devices.now();
        send(link, "renew");
        // No answer means that the host could not decide. Ask again until the lease ends.
        after(current, "renew", RENEW_GAP_MS, () => renew(current, link));
    }

    // A new seat needs a new connection. A microphone that is already open stays open.
    async function connect(current: Call) {
        if (!await openMicrophone(current) || call !== current) return;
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
        const peer = current.peer = devices.peer(voicePeerConfiguration(current.turn!));
        const active = () => call === current && current.peer === peer;
        if (picture) picture.wire(peer);
        else wireVoiceMedia(peer, current.stream, current.playbacks, devices.play, MAX_VOICE_SLOTS);
        applyControls();
        peer.onconnectionstatechange = () => { if (active()) mediaChanged(current, peer); };
        after(current, "connect", CONNECT_MS, () => finish("unavailable"));
        notify();
        if (active()) await offer(current, peer);
    }

    async function offer(current: Call, peer: RTCPeerConnection, options?: RTCOfferOptions) {
        const { link } = current;
        const active = () => call === current && current.peer === peer && current.link === link && !link?.closed;
        if (!link) return;
        current.offering = true;
        const urls = current.turn?.urls ?? [];
        let udpGathered: (() => void) | undefined;
        const udp = urls.some(isUdpTurn) && urls.some(url => !isUdpTurn(url))
            ? new Promise<void>(resolve => { udpGathered = resolve; }) : undefined;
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
            if (!active()) return;
            if (!candidate || isUdpRelay(candidate)) udpGathered?.();
            if (!candidate) return;
            if (offered) tell(candidate);
            else if (waiting.length < MAX_CANDIDATES) waiting.push(candidate);
        };
        const description = await peer.createOffer(options);
        if (!active()) return;
        await peer.setLocalDescription(description);
        if (!active()) return;
        if (udp && peer.iceGatheringState !== "complete") {
            const signal = link.abort.signal;
            const ready = () => udpGathered?.();
            const timer = setTimeout(ready, UDP_RELAY_GRACE_MS);
            signal.addEventListener("abort", ready, { once: true });
            await udp;
            clearTimeout(timer);
            signal.removeEventListener("abort", ready);
            if (!active()) return;
        }
        current.offeredAt = devices.now();
        send(link, "offer", { sdp: description.sdp ?? "" });
        offered = true;
        for (const candidate of waiting) tell(candidate);
        after(current, "answer", ANSWER_MS, () => lost(current, link));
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
        if (state === "disconnected") after(current, "disconnected", DISCONNECTED_MS, () => networkChanged());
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
        if (wait > 0) return after(current, "restart", wait, () => restartIce(current));
        clear("restart", "disconnected");
        current.restart = current.unanswered = false;
        // A connection that is still up keeps carrying the call whatever comes of the restart.
        if (peer.connectionState !== "connected") after(current, "connect", CONNECT_MS, () => finish("unavailable"));
        try {
            peer.setConfiguration(voicePeerConfiguration(turn));
        } catch (cause) {
            return finish("unavailable", cause);
        }
        offer(current, peer, { iceRestart: true }).catch(cause => {
            if (call === current && current.link === link && !link.closed) finish("unavailable", cause);
        });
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
        error = sentBack = undefined;
        notify();
    }

    /** The relay's address that carries the audio now. */
    async function relayUrl(): Promise<string | undefined> {
        const stats = await call?.peer?.getStats();
        const find = (id: unknown) => typeof id === "string" ? stats?.get(id) : undefined;
        const transport = [...stats?.values() ?? []].find(({ type }) => type === "transport");
        return find(find(transport?.selectedCandidatePairId)?.localCandidateId)?.url;
    }

    return {
        snapshot,
        relayUrl,
        /** Only for a click by the member. Takes the seat from another device. */
        join(channelId: string, seat: VoiceSeat | PictureSeat, version: VoiceVersion = 1, onStage = false) {
            if (place) leave();
            // Everybody begins a stage in the audience.
            place = onStage ? { channelId, seat: "listen", version, stage: true } : { channelId, seat, version };
            sentBack = undefined;
            retries = 0;
            lostAt = undefined;
            authorityRetried = false;
            ended = error = undefined;
            return begin(place, true);
        },
        /** Only for a click, after the host has let the member speak in this stage. Opens the microphone. */
        speak() {
            if (!place?.stage || place.seat === "publish") return;
            place = { ...place, seat: "publish" };
            moving = true;
            sentBack = undefined;
            // The seat in the audience goes on at the host until the new one replaces it.
            return begin(place, true);
        },
        /** Back to the audience. The microphone closes before the host is asked. */
        listen() {
            if (!place?.stage || place.seat !== "publish") return;
            place = { ...place, seat: "listen" };
            moving = true;
            sentBack = undefined;
            return begin(place, false);
        },
        setMuted: (value: boolean) => control({ muted: value }),
        setDeafened: (value: boolean) => control({ deafened: value }),
        changeMicrophone,
        networkChanged,
        /** Ends the call for good. A reason is shown to the member. */
        leave
    };
}
