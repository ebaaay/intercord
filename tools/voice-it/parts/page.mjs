/* global window, RTCPeerConnection */
// The plugin's own call engine and playback, in the test page. Only the decoder comes from packages/protocol.
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export const stub = false;

async function installClient({ engine, audio, decoder }) {
    const [{ createVoiceEngine }, { captureVoice, playVoice }, { parseVoiceSignalJson }] =
        await Promise.all([engine, audio, decoder].map(source => import(source)));
    const watchers = new Set();
    const call = createVoiceEngine({
        decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq),
        connect({ message, close }) {
            const wire = window.voiceWire.open();
            wire.onmessage = message;
            wire.onclose = () => close();
            return wire;
        },
        // The tones must arrive as they are.
        capture: () => captureVoice({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
        play: playVoice,
        peer: configuration => new RTCPeerConnection(configuration),
        now: () => performance.now(),
        random: () => Math.random()
    }, snapshot => { for (const watcher of [...watchers]) watcher(snapshot); });

    window.voiceClient = {
        join: channel => new Promise((resolve, reject) => {
            const watch = ({ phase, ended, error }) => {
                if (phase === "connected") resolve();
                else if (phase === "idle" || phase === "waiting") reject(new Error(`the call ended: ${ended} ${error ?? ""}`));
                else return;
                watchers.delete(watch);
            };
            void call.join(channel, "publish");
            watchers.add(watch);
        }),
        async setMuted(muted) { call.setMuted(muted); },
        async setDeafened(deafened) { call.setDeafened(deafened); },
        async leave() { call.leave(); },
        state() {
            const { phase, ended, muted, deafened, microphone, participants, speaking } = call.snapshot();
            return { phase, ended, muted, deafened, microphone, participants: [...participants.values()], speaking: [...speaking] };
        }
    };
}

async function moduleUrl(path) {
    const source = stripTypeScriptTypes(await readFile(new URL(`../../../${path}`, import.meta.url), "utf8"));
    return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

export default async () => {
    const [engine, audio, decoder] = await Promise.all(
        ["apps/vencord/plugin/voiceEngine.ts", "apps/vencord/plugin/voiceAudio.ts", "packages/protocol/voice.ts"].map(moduleUrl));
    return `await (${installClient})(${JSON.stringify({ engine, audio, decoder })});`;
};
