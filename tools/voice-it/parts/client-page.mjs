/* global window, RTCPeerConnection */
// The plugin's call of the window, with its main process behind the harness. See signaling.mjs.
import { moduleUrl } from "./page.mjs";
import { installScreens, screenModules } from "./screens.mjs";

export const stub = false;

async function installClient({ call, audio, decoder }) {
    const [{ createVoiceCall }, { captureVoice, playVoice }, { parseVoiceSignalJson }] =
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
    const native = new Proxy({}, { get: (_, name) => (...args) => new Promise((resolve, reject) => {
        waiting.set(count += 1, { resolve, reject });
        wire.send(JSON.stringify({ id: count, name, args }));
    }) });
    const voice = createVoiceCall({
        native,
        newKey: () => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`,
        clicked: () => navigator.userActivation.isActive,
        decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq, true),
        // The tones must arrive as they are.
        capture: () => captureVoice({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
        play: playVoice,
        peer: configuration => new RTCPeerConnection(configuration),
        now: () => performance.now(),
        random: () => Math.random()
    });
    window.voiceClient = {
        openScreens: (sources, install, channel) => install(sources, voice, { channel: { id: channel, name: channel, type: "voice", canConnect: true, canSpeak: true }, members: [] }),
        // Through the button of the channel's view, as a member does it.
        join: () => new Promise((resolve, reject) => {
            if (voice.snapshot().phase !== "idle") window.voiceScreens.press("panel", "Disconnect");
            window.voiceScreens.press("view", "Join Voice");
            const stop = voice.subscribe(() => {
                const { phase, ended, error } = voice.snapshot();
                if (phase === "connected") resolve();
                else if (phase === "idle" || phase === "waiting") reject(new Error(`the call ended: ${ended} ${error ?? ""}`));
                else return;
                stop();
            });
        }),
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
    const call = await moduleUrl("apps/vencord/plugin/voiceCall.ts", { "./voiceEngine.ts": engine });
    return `await (${installClient})(${JSON.stringify({ call, audio, decoder })});
        window.voiceClient.openScreens(${JSON.stringify(await screenModules())}, ${installScreens}, "voice-it");`;
};
