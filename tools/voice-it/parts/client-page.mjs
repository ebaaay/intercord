/* global window, AudioContext, RTCPeerConnection */
// The plugin's call of the window, with its main process behind the harness. See signaling.mjs.
import { moduleUrl } from "./page.mjs";
import { installScreens, screenModules } from "./screens.mjs";

export const stub = false;

async function installClient({ call, audio, decoder }) {
    const [{ createVoiceCall }, { captureVoice, playVoice }, { parseVoiceSignalJson, parseVoiceSignalV2Json }] =
        await Promise.all([call, audio, decoder].map(source => import(source)));
    const wire = window.voiceWire.open();
    const waiting = new Map();
    let count = 0;
    wire.onmessage = text => {
        const { id, result, error } = JSON.parse(text);
        const { resolve, reject } = waiting.get(id);
        waiting.delete(id);
        if (error === undefined) resolve(result);
        else reject(new Error(error));
    };
    // The main process of this window, or for the crowd that of another member's.
    const nativeOf = as => new Proxy({}, { get: (_, name) => (...args) => new Promise((resolve, reject) => {
        waiting.set(count += 1, { resolve, reject });
        wire.send(JSON.stringify({ id: count, name, args, as }));
    }) });
    const devices = {
        newKey: () => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`,
        clicked: () => navigator.userActivation.isActive,
        decode: (text, seq, version) => (version === 2 ? parseVoiceSignalV2Json : parseVoiceSignalJson)(text, "gateway", seq, true),
        // The tones must arrive as they are.
        capture: () => captureVoice({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
        play(track) {
            const playback = playVoice(track);
            const slot = playing.length;
            playing.push({ silent: true });
            return { ...playback, setSilent(silent) { playing[slot].silent = silent; playback.setSilent(silent); } };
        },
        peer: configuration => new RTCPeerConnection(configuration),
        now: () => performance.now(),
        random: () => Math.random()
    };
    // What the page plays in each slot of its newest connection.
    let playing = [];
    const voice = createVoiceCall({ native: nativeOf(), ...devices, peer(configuration) { playing = []; return devices.peer(configuration); } });
    // The same line as in voice.ts.
    window.addEventListener("online", () => voice.networkChanged());

    // Other members in this page, each with a call and a tone of their own, for a full room.
    const crowd = new Map();
    const connected = call => new Promise((resolve, reject) => {
        const stop = call.subscribe(() => {
            const { phase, ended, error } = call.snapshot();
            if (phase === "connected") resolve();
            else if (phase === "idle" || phase === "waiting") reject(new Error(`the call ended: ${ended} ${error ?? ""}`));
            else return;
            stop();
        });
    });
    const sound = new AudioContext();
    window.voiceCrowd = {
        async join(name, hz, muted) {
            crowd.get(name)?.leave();
            const call = createVoiceCall({
                native: nativeOf(name), ...devices, clicked: () => true, play: playVoice, peer: window.voiceProbe.plainPeer,
                async capture() {
                    const output = sound.createMediaStreamDestination(), tone = sound.createOscillator(), volume = sound.createGain();
                    tone.frequency.value = hz;
                    volume.gain.value = 0.3;
                    tone.connect(volume).connect(output);
                    tone.start();
                    return output.stream;
                }
            });
            crowd.set(name, call);
            call.setMuted(muted);
            void call.join({ visit: "", accountId: "", address: "", channelId: "voice-it", channelName: "", communityName: "" }, "publish");
            // Not earlier: a join first ends what was before.
            await connected(call);
        },
        async mute(name, muted) { crowd.get(name).setMuted(muted); },
        async leave(name) { crowd.get(name)?.leave(); crowd.delete(name); },
        async leaveAll() { for (const call of crowd.values()) call.leave(); crowd.clear(); }
    };
    let log = [], recorder;
    window.voiceClient = {
        openScreens: (sources, install, channel) => install(sources, voice, { channel: { id: channel, name: channel, type: "voice", canConnect: true, canSpeak: true }, members: [] }),
        // Through the button of the channel's view, as a member does it.
        join: (channel, seat) => new Promise((resolve, reject) => {
            window.voiceScreens.open(channel, seat);
            if (voice.snapshot().phase !== "idle") window.voiceScreens.press("panel", "Disconnect");
            window.voiceScreens.press("view", "Join Voice");
            connected(voice).then(resolve, reject);
        }),
        // What every slot carries, whether the page plays it, and whose name it shows for it.
        record() {
            log = [];
            clearInterval(recorder);
            recorder = setInterval(() => {
                const holders = new Map([...voice.snapshot().participants.values()].map(({ slot, member }) => [slot, member]));
                for (const [slot, samples] of window.voiceProbe.slots(window.voiceProbe.now() - 100).entries()) {
                    const sample = samples.at(-1);
                    if (sample) log.push({ at: sample.at, hz: sample.hz, db: sample.db, slot, silent: playing[slot]?.silent ?? true, holder: holders.get(slot) ?? null });
                }
            }, 50);
        },
        recorded() {
            clearInterval(recorder);
            return log;
        },
        async setMuted(muted) { voice.setMuted(muted); },
        async setDeafened(deafened) { voice.setDeafened(deafened); },
        async leave() { if (voice.snapshot().phase !== "idle") window.voiceScreens.press("panel", "Disconnect"); },
        state() {
            const { participants, speaking, place, ...state } = voice.snapshot();
            return { ...state, inCall: Boolean(place), participants: [...participants.values()], speaking: [...speaking] };
        }
    };
}

export default async () => {
    const audio = await moduleUrl("apps/vencord/plugin/voiceAudio.ts");
    const decoder = await moduleUrl("apps/vencord/plugin/voiceSignal.ts");
    const timers = await moduleUrl("apps/vencord/plugin/voiceEngineTimers.ts");
    const engine = await moduleUrl("apps/vencord/plugin/voiceEngine.ts", {
        "./voiceAudio.ts": audio, "./voiceSignal.ts": decoder, "./voiceEngineTimers.ts": timers
    });
    const wires = await moduleUrl("apps/vencord/plugin/voiceWire.ts");
    const call = await moduleUrl("apps/vencord/plugin/voiceCall.ts", { "./voiceEngine.ts": engine, "./voiceWire.ts": wires });
    return `await (${installClient})(${JSON.stringify({ call, audio, decoder })});
        window.voiceClient.openScreens(${JSON.stringify(await screenModules())}, ${installScreens}, "voice-it");`;
};
