// The cameras and screens of the running call: what this member shares and what they
// watch. Each has a connection of its own, with the engine of a call. Nothing is
// captured or received without a click, and nothing outlives the call.
// Uses only browser APIs, as voiceCall.ts.
import { type MediaCapture, qualities } from "./mediaCapture.ts";
import type { VoiceCall } from "./voiceCall";
import { createVoiceEngine } from "./voiceEngine.ts";
import type { VoiceDevices, VoiceEnd } from "./voiceEngineTypes";
import type { PictureSeat, PictureSource, VoiceTurn } from "./voiceSignal";
import { createWires, type WireNative } from "./voiceWire.ts";

/** How long a lost picture tries to come back, and how long its viewers wait for it. */
const RETURN_MS = 30_000;
const AGAIN_MS = 45_000;
const LOOK_MS = 1000;
/** A double click on "turn off" must not turn it on again. */
const DOUBLE_CLICK_MS = 500;
export const sources = ["camera", "screen"] as const satisfies PictureSource[];

export interface PicturesNative extends WireNative {
    voicePicture(call: string, key: string, source: PictureSource, seat: PictureSeat): Promise<void>;
}

/** `asking` is the time at which the system or the picker asks the member. */
export interface Shared { phase: "asking" | "starting" | "live" | "reconnecting"; track?: MediaStreamTrack; }
export interface Watched { phase: "starting" | "live" | "reconnecting"; member: string; track?: MediaStreamTrack; }
/** Why one ended. `capture` is the system or the picker, `gone` a device that went away and `call` the call. */
export interface PictureProblem { source: PictureSource; seat: PictureSeat; reason: VoiceEnd | "capture" | "gone" | "call"; error?: string; }

export interface PicturesState {
    shared: Readonly<Partial<Record<PictureSource, Shared>>>;
    watched: Readonly<Partial<Record<PictureSource, Watched>>>;
    problem?: PictureProblem;
    /** What this member sends at most, as a height. */
    quality: Readonly<Record<PictureSource, number>>;
}

type Parts = Pick<VoiceDevices, "decode" | "peer" | "now" | "random"> & {
    voice: Pick<VoiceCall, "subscribe" | "snapshot" | "callKey" | "relayUrl">;
    native: PicturesNative;
    capture: MediaCapture;
    /** Returns how to change the quality. */
    send(peer: RTCPeerConnection, source: PictureSource, track: MediaStreamTrack, quality: number): (quality: number) => void;
    receive(peer: RTCPeerConnection): MediaStreamTrack;
    newKey(): string;
    /** Whether the member has just clicked or pressed a key. */
    clicked(): boolean;
};

// Each address costs a relay, so a picture takes only the one on which the call already runs.
function oneRelay(turn: VoiceTurn, used: string | undefined): VoiceTurn {
    return { ...turn, urls: [used !== undefined && turn.urls.includes(used) ? used : turn.urls[0]] };
}

export function createPictures({ voice, native, capture, send, receive, newKey, clicked, ...devices }: Parts) {
    const listeners = new Set<() => void>();
    type Line = ReturnType<typeof connection>;
    const lines: Record<PictureSeat, Map<PictureSource, Line>> = { send: new Map(), watch: new Map() };
    // Whose picture to watch again when it comes back, which a lost connection looks like.
    const again = new Map<PictureSource, { member: string; until: number; }>();
    let shared: PicturesState["shared"] = {};
    let watched: PicturesState["watched"] = {};
    let problem: PictureProblem | undefined;
    // For as long as this window is open.
    let quality: PicturesState["quality"] = { camera: qualities.camera[0], screen: qualities.screen[0] };
    const tune = new Map<PictureSource, (quality: number) => void>();
    const stoppedAt = new Map<PictureSource, number>();
    let state: PicturesState = { shared, watched, quality };
    let running: string | undefined;

    function notify() {
        state = { shared, watched, quality, ...problem && { problem } };
        for (const listener of [...listeners]) listener();
    }

    /** `changed` gets the phase, or the reason of an end. */
    function connection(source: PictureSource, seat: PictureSeat, wire: (peer: RTCPeerConnection) => void, changed: (phase?: Watched["phase"], ended?: VoiceEnd) => void) {
        let used: string | undefined;
        let over = false;
        let live = false;
        const wires = createWires(native, () => end("leave"));
        const engine = createVoiceEngine({
            ...devices, connect: wires.connect,
            turn: turn => oneRelay(turn, used),
            capture: () => Promise.reject(new Error("A picture has no microphone")),
            play: () => { throw new Error("A picture has no sound"); },
            picture: { source, wire, returnMs: RETURN_MS }
        }, ({ phase, ended }) => {
            if (over) return;
            live ||= phase === "connected";
            if (phase === "idle") return end(ended);
            // Only a lost connection comes back by itself. Nobody is filmed while the host says no.
            if (phase === "waiting" && seat === "send" && ended !== "unavailable" && ended !== "expired") return end(ended);
            changed(phase === "connected" ? "live" : live ? "reconnecting" : "starting");
        });
        function close() {
            if (over) return;
            over = true;
            engine.leave();
            wires.stop();
        }
        function end(ended?: VoiceEnd) {
            close();
            changed(undefined, ended ?? "leave");
        }
        return {
            close,
            networkChanged: engine.networkChanged,
            async open() {
                const call = voice.callKey(), channel = voice.snapshot().channelId;
                if (!call || !channel) return end("leave");
                used = await voice.relayUrl().catch(() => undefined);
                if (over) return;
                const key = newKey();
                const started = await wires.start(key, () => native.voicePicture(call, key, source, seat)).catch(() => end("unsupported"));
                if (started && !over) await engine.join(channel, seat, 2);
            }
        };
    }

    function drop(seat: PictureSeat, source: PictureSource) {
        const line = lines[seat].get(source);
        lines[seat].delete(source);
        line?.close();
        if (seat === "send") tune.delete(source);
        if (seat === "send") shared = { ...shared, [source]: undefined };
        else watched = { ...watched, [source]: undefined };
    }

    /** Capture stops before anything else, whatever ended it. */
    function stopSharing(source: PictureSource, why?: Omit<PictureProblem, "source" | "seat">) {
        capture.stop(source);
        drop("send", source);
        if (why) problem = { source, seat: "send", ...why };
        notify();
    }

    async function share(source: PictureSource) {
        if (!clicked() || shared[source] || voice.snapshot().phase !== "connected" || !voice.snapshot().pictures) return;
        if (devices.now() - (stoppedAt.get(source) ?? -Infinity) < DOUBLE_CLICK_MS) return;
        problem = undefined;
        const mine: Shared = { phase: "asking" };
        shared = { ...shared, [source]: mine };
        notify();
        let track: MediaStreamTrack | undefined;
        try {
            track = await capture.start(source, () => stopSharing(source, source === "camera" ? { reason: "gone" } : undefined));
        } catch (cause) {
            const error = cause instanceof Error || cause instanceof DOMException ? cause.name : "Error";
            return stopSharing(source, { reason: "capture", error });
        }
        // Stopped while the member was asked.
        if (!track || shared[source] !== mine) return;
        const picture = track;
        shared = { ...shared, [source]: { phase: "starting", track } };
        const line = connection(source, "send", peer => { tune.set(source, send(peer, source, picture, quality[source])); }, (phase, ended) => {
            if (lines.send.get(source) !== line) return;
            // The member's own stop does not come through here, so these two are the host's or the main process's doing.
            if (!phase) return stopSharing(source, { reason: ended === "leave" || ended === "lost" ? "unavailable" : ended! });
            shared = { ...shared, [source]: { phase, track: picture } };
            notify();
        });
        lines.send.set(source, line);
        notify();
        await line.open();
    }

    const shows = (source: PictureSource) => [...voice.snapshot().participants.values()].find(entry => entry[source])?.member;

    function stopWatching(source: PictureSource, reason?: VoiceEnd) {
        const { member } = watched[source] ?? {};
        drop("watch", source);
        again.delete(source);
        // Somebody who stopped may show something else next. Only a lost picture is still the one that was chosen.
        if (reason === "lost" && member) again.set(source, { member, until: devices.now() + AGAIN_MS });
        else if (reason && reason !== "leave") problem = { source, seat: "watch", reason };
        notify();
        // It may be back already. Not at once, because the list of people can still be the old one.
        if (reason === "lost") setTimeout(callChanged, LOOK_MS);
    }

    function open(source: PictureSource, member: string) {
        drop("watch", source);
        again.delete(source);
        watched = { ...watched, [source]: { phase: "starting", member } };
        let track: MediaStreamTrack | undefined;
        const line = connection(source, "watch", peer => { track = receive(peer); }, (phase, ended) => {
            if (lines.watch.get(source) !== line) return;
            if (!phase) return stopWatching(source, ended);
            watched = { ...watched, [source]: { phase, member, ...track && { track } } };
            notify();
        });
        lines.watch.set(source, line);
        notify();
        return line.open();
    }

    function callChanged() {
        const { phase, participants } = voice.snapshot();
        const call = phase === "connected" || phase === "reconnecting" ? voice.callKey() : undefined;
        if (running && call !== running) {
            // The same call, which comes back by itself.
            const lost = voice.callKey() === running;
            capture.stopAll();
            for (const source of sources) {
                if (shared[source] && lost) problem = { source, seat: "send", reason: "call" };
                const { member } = watched[source] ?? {};
                drop("send", source);
                drop("watch", source);
                // While this member's own call comes back, whoever they watched may still be there.
                if (!lost) again.delete(source);
                else if (member) again.set(source, { member, until: Infinity });
            }
            if (!lost) problem = undefined;
            notify();
        }
        running = call;
        if (!call || phase !== "connected" || !participants.size) return;
        for (const source of sources) {
            const member = shows(source), mine = watched[source], wanted = again.get(source);
            // Another member's picture is another choice. If nobody shows one, the host is about to say why.
            if (mine && member && mine.member !== member) stopWatching(source, "leave");
            else if (!mine && wanted) {
                if (wanted.until === Infinity) wanted.until = devices.now() + AGAIN_MS;
                if (wanted.until < devices.now()) again.delete(source);
                else if (wanted.member === member) void open(source, member);
            }
        }
    }
    voice.subscribe(callChanged);

    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        snapshot: () => state,
        /** Only for a click. Opens the camera, or the picker for a window or screen. */
        share,
        stopSharing(source: PictureSource) {
            stoppedAt.set(source, devices.now());
            stopSharing(source);
        },
        /** Before or during a share. The picture itself goes on. */
        setQuality(source: PictureSource, height: number) {
            if (!qualities[source].some(known => known === height)) return;
            quality = { ...quality, [source]: height };
            tune.get(source)?.(height);
            notify();
        },
        /** Only for a click. The picture of whoever shows one now. */
        async watch(source: PictureSource) {
            const member = shows(source);
            if (!clicked() || !member || watched[source] || voice.snapshot().phase !== "connected") return;
            problem = undefined;
            await open(source, member);
        },
        stopWatching: (source: PictureSource) => stopWatching(source),
        /** After the member has read it. */
        dismiss() {
            problem = undefined;
            notify();
        },
        networkChanged() { for (const seat of [lines.send, lines.watch]) for (const line of seat.values()) line.networkChanged(); }
    };
}

export type Pictures = ReturnType<typeof createPictures>;
