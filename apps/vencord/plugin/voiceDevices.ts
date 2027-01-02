// The microphone, speaker and volume that the member chose in Discord. Only reads
// Discord's store. Whatever it cannot tell is the system's default, except the camera.
import { MediaEngineStore } from "@webpack/common";

import { cameraDevice, CHOICE_UNKNOWN } from "./mediaCapture";
import { captureVoice, playVoice, type VoicePlayback } from "./voiceAudio";

interface Choice { id: string; name: string; }

function read<T>(ask: () => T, otherwise: T): T {
    try {
        return ask() ?? otherwise;
    } catch {
        return otherwise;
    }
}

const chosen = {
    audioinput: () => read<Choice | undefined>(() => MediaEngineStore.getInputDevices()[MediaEngineStore.getInputDeviceId()], undefined),
    audiooutput: () => read<Choice | undefined>(() => MediaEngineStore.getOutputDevices()[MediaEngineStore.getOutputDeviceId()], undefined),
    videoinput: (id?: string) => read<Choice | undefined>(() => MediaEngineStore.getVideoDevices()[id!], undefined)
};

// Discord's desktop app has an audio engine with its own IDs, so there only the name
// tells. Chromium adds the USB IDs to it. Two devices with one name decide nothing.
async function chromiumId(kind: keyof typeof chosen, id?: string) {
    const choice = chosen[kind](id);
    if (!choice || choice.id === "default") return undefined;
    const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(device => device.kind === kind);
    if (devices.some(({ deviceId }) => deviceId === choice.id)) return choice.id;
    const named = choice.name ? devices.filter(({ label }) => label === choice.name || label.startsWith(choice.name + " (")) : [];
    return named.length === 1 ? named[0].deviceId : undefined;
}

export async function captureChosen(): Promise<MediaStream> {
    const settings = {
        echoCancellation: read(() => MediaEngineStore.getEchoCancellation(), true),
        noiseSuppression: read(() => MediaEngineStore.getNoiseSuppression(), true),
        autoGainControl: read(() => MediaEngineStore.getAutomaticGainControl(), true)
    };
    const deviceId = await chromiumId("audioinput");
    if (!deviceId) return captureVoice(settings);
    return captureVoice({ ...settings, deviceId }).catch(error => {
        // It may have been unplugged since. Any other fault is shown, and opens no other microphone.
        if (error?.name === "NotFoundError" || error?.name === "OverconstrainedError") return captureVoice(settings);
        throw error;
    });
}

/** The stored choice. `getVideoDeviceId` names any other camera instead if the chosen one is unplugged. */
async function cameraId() {
    const id = read<unknown>(() => MediaEngineStore.getSettings().videoDeviceId, undefined);
    if (id === "default") return undefined;
    if (typeof id !== "string" || !id) throw new DOMException("Discord's choice cannot be read", CHOICE_UNKNOWN);
    // Chromium says itself whether it has a camera with this ID, and opens no other one.
    return await chromiumId("videoinput", id) ?? id;
}
export const chosenCamera = cameraDevice(cameraId);

// Discord goes up to 200 percent, a media element only to 100.
const volume = () => Math.min(Math.max(read(() => MediaEngineStore.getOutputVolume(), 100), 0), 100) / 100;

const playing = new Set<VoicePlayback>();
async function useSpeaker(playbacks: Iterable<VoicePlayback>) {
    const all = [...playbacks];
    for (const playback of all) playback.setVolume(volume());
    const deviceId = await chromiumId("audiooutput") ?? "";
    for (const playback of all) if (playing.has(playback)) playback.setSpeaker(deviceId);
}

export function playChosen(track: MediaStreamTrack): VoicePlayback {
    const playback = playVoice(track);
    const own: VoicePlayback = {
        ...playback,
        stop() {
            playing.delete(own);
            playback.stop();
        }
    };
    playing.add(own);
    void useSpeaker([own]);
    return own;
}

/** Muted or deafened in Discord, or silent there until a key is pressed, which a call here does not know. Also if Discord cannot tell. */
export const silentInDiscord = () => read(() => {
    // In a browser and in Vesktop, Discord counts as muted until it first uses the microphone. Its own calls then
    // start with the stored setting, and so do these.
    const muted = MediaEngineStore.isEnabled() === false ? MediaEngineStore.getSettings().mute : MediaEngineStore.isSelfMute();
    return muted !== false || MediaEngineStore.isSelfDeaf() !== false || MediaEngineStore.getMode() !== "VOICE_ACTIVITY";
}, true);

/** Follows a change in Discord's settings during a call. Muting there mutes here, and nothing there unmutes. Returns the end of it. */
export function followChoices(changeMicrophone: () => void, mute: () => void) {
    const now = () => ({ silent: silentInDiscord(), input: chosen.audioinput()?.id, output: chosen.audiooutput()?.id, volume: volume() });
    let last = now();
    function changed() {
        const before = last;
        last = now();
        if (last.silent && !before.silent) mute();
        if (last.input !== before.input) changeMicrophone();
        if (last.output !== before.output || last.volume !== before.volume) void useSpeaker(playing);
    }
    read(() => MediaEngineStore.addChangeListener(changed), undefined);
    return () => read(() => MediaEngineStore.removeChangeListener(changed), undefined);
}
