/* global window, AudioContext, Audio, MediaStream */
// Injected into the page before the voice code. It wraps the browser's own WebRTC, so the readings come from
// the connection itself and stay the same whichever voice code is plugged in. Levels are read with an analyser
// on the received track, before any playback control of the page.
export function installProbe() {
    const Native = window.RTCPeerConnection;
    const peers = [];
    const context = new AudioContext();
    // The checks can move the clock of the page. What is read here keeps the right time.
    const clock = Date.now.bind(Date);
    let shift = 0;
    Date.now = () => clock() + shift;
    const state = window.voiceProbe = { policy: null, microphone: null, peers };
    // A changed client that does not end its call when the lease does. No other wait of the engine is that long and matters.
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (run, ms, ...values) => state.endless && ms > 45_000 ? 0 : wait(run, ms, ...values);
    state.now = clock;
    state.shiftClock = ms => { shift = ms; };
    // Every microphone track and every audio element the page ever used.
    const captured = [];
    const elements = [];
    const play = Audio.prototype.play;
    Audio.prototype.play = function (...args) {
        if (!elements.includes(this)) elements.push(this);
        return play.apply(this, args);
    };
    state.live = () => captured.filter(track => track.readyState === "live").length;
    state.captures = () => captured.length;
    state.audible = () => elements.filter(element => !element.paused && !element.muted && element.srcObject).length;

    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
        if (!state.microphone) {
            const stream = await capture(constraints);
            captured.push(...stream.getAudioTracks());
            return stream;
        }
        const output = context.createMediaStreamDestination();
        // The proofs change these while the call runs.
        state.tones = state.microphone.map(({ hz, gain }) => {
            const tone = context.createOscillator();
            const volume = context.createGain();
            tone.frequency.value = hz;
            volume.gain.value = gain;
            tone.connect(volume).connect(output);
            tone.start();
            return { hz: tone.frequency, gain: volume.gain };
        });
        captured.push(...output.stream.getAudioTracks());
        return output.stream;
    };

    window.RTCPeerConnection = class RTCPeerConnection extends Native {
        constructor(configuration) {
            super(state.policy ? { ...configuration, iceTransportPolicy: state.policy } : configuration);
            const peer = { connection: this, candidates: [], meters: [] };
            peers.push(peer);
            this.addEventListener("icecandidate", event => {
                if (event.candidate?.candidate) peer.candidates.push(event.candidate.candidate);
            });
            this.addEventListener("track", event => {
                if (event.track.kind !== "audio") return;
                // Chromium only feeds a remote track into Web Audio while a media element holds it.
                const element = new Audio();
                element.muted = true;
                element.srcObject = new MediaStream([event.track]);
                const analyser = context.createAnalyser();
                analyser.fftSize = 4096;
                analyser.smoothingTimeConstant = 0;
                const source = context.createMediaStreamSource(element.srcObject);
                source.connect(analyser);
                peer.meters.push({ element, source, analyser, samples: [], slot: this.getTransceivers().indexOf(event.transceiver) - 1 });
            });
        }
    };

    // For the crowd of a full room, which has too many tracks to measure them all.
    state.plainPeer = configuration => new Native(configuration);

    const wave = new Float32Array(4096);
    const spectrum = new Float32Array(2048);
    setInterval(() => {
        for (const peer of peers) {
            if (peer.connection.connectionState === "closed") {
                // Let go of finished calls, or every new one costs more memory.
                for (const { element, source } of peer.meters.splice(0)) {
                    source.disconnect();
                    element.srcObject = null;
                }
                continue;
            }
            for (const { analyser, samples } of peer.meters) {
                analyser.getFloatTimeDomainData(wave);
                analyser.getFloatFrequencyData(spectrum);
                const power = wave.reduce((sum, value) => sum + value * value, 0) / wave.length;
                const loudest = spectrum.reduce((best, value, index) => value > spectrum[best] ? index : best, 0);
                // The loudest sound that is not the tone itself, in dB below it.
                const rest = spectrum.reduce((best, value, index) => Math.abs(index - loudest) > 6 ? Math.max(best, value) : best, -Infinity);
                const below = Math.round(spectrum[loudest] - rest);
                samples.push({
                    below: Number.isFinite(below) ? below : 120,
                    at: clock(),
                    db: Math.max(-120, Math.round(100 * Math.log10(power)) / 10),
                    hz: Math.round(loudest * context.sampleRate / analyser.fftSize),
                    clock: context.currentTime
                });
                if (samples.length > 200) samples.shift();
            }
        }
    }, 50);

    const current = () => peers.findLast(peer => peer.connection.connectionState !== "closed");
    state.samples = since => (current()?.meters ?? []).map(meter => meter.samples.filter(sample => sample.at >= since));
    // The same by receive slot.
    state.slots = since => Array.from({ length: 16 }, (_, slot) =>
        (current()?.meters ?? []).filter(meter => meter.slot === slot).flatMap(meter => meter.samples.filter(sample => sample.at >= since)));
    state.offered = () => {
        const peer = peers.at(-1);
        return {
            candidates: peer?.candidates ?? [],
            sdp: peer?.connection.localDescription?.sdp ?? "",
            servers: (peer?.connection.getConfiguration().iceServers ?? []).flatMap(server => server.urls)
        };
    };
    state.transport = async () => {
        const peer = current();
        const result = { peers: peers.length, state: peer?.connection.connectionState ?? "none", received: 0, lost: 0, sent: 0, lastPacketAt: 0 };
        if (!peer) return result;
        const stats = await peer.connection.getStats();
        for (const entry of stats.values()) {
            if (entry.type === "inbound-rtp") {
                result.received += entry.packetsReceived;
                result.lost += entry.packetsLost;
                result.lastPacketAt = Math.max(result.lastPacketAt, entry.lastPacketReceivedTimestamp ?? 0);
            }
            if (entry.type === "outbound-rtp") result.sent += entry.packetsSent;
            if (entry.type === "transport" && entry.selectedCandidatePairId) {
                const local = stats.get(stats.get(entry.selectedCandidatePairId)?.localCandidateId);
                result.type = local?.candidateType;
                result.protocol = local?.relayProtocol;
            }
        }
        return result;
    };
}
