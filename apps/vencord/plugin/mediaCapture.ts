// The camera and the screen of this window. Each request is registered before the
// system or the picker is asked, so that whatever ends it also ends a track that
// arrives later. The two never share anything, and neither ever opens the other.
// Uses only browser APIs, as voiceAudio.ts.
import type { PictureSource } from "./voiceSignal";

export interface CaptureDevice {
    /** Asks the system or the picker. Called only after a click. Once `wanted` says no, it may open nothing more. */
    open(wanted: () => boolean): Promise<MediaStream>;
    /** Sets the size and the kind of picture. The track is registered already. */
    prepare(track: MediaStreamTrack): Promise<void>;
}

export function createMediaCapture(devices: Record<PictureSource, CaptureDevice>) {
    const entries = new Map<PictureSource, { track?: MediaStreamTrack; }>();

    function stop(source: PictureSource) {
        const entry = entries.get(source);
        entries.delete(source);
        entry?.track?.stop();
    }

    return {
        /**
         * Undefined if it was stopped meanwhile, with nothing left open. `gone` runs when the track ends by
         * itself: the member stopped it in the system, closed the window or pulled out the camera.
         */
        async start(source: PictureSource, gone: () => void): Promise<MediaStreamTrack | undefined> {
            stop(source);
            const entry: { track?: MediaStreamTrack; } = {};
            const mine = () => entries.get(source) === entry;
            entries.set(source, entry);
            try {
                const stream = await devices[source].open(mine);
                const [track] = stream.getVideoTracks();
                // A picker may add sound, which nobody here would hear or see.
                for (const other of stream.getTracks()) if (other !== track || !mine()) other.stop();
                if (!mine()) return undefined;
                if (!track) throw new DOMException("No picture", "NotFoundError");
                entry.track = track;
                track.addEventListener("ended", () => {
                    if (!mine()) return;
                    entries.delete(source);
                    gone();
                });
                await devices[source].prepare(track);
                if (!mine()) return undefined;
                if (track.readyState === "ended") throw new DOMException("The picture has ended", "AbortError");
                return track;
            } catch (cause) {
                if (!mine()) return undefined;
                stop(source);
                throw cause;
            }
        },
        stop,
        stopAll() { for (const source of [...entries.keys()]) stop(source); }
    };
}

export type MediaCapture = ReturnType<typeof createMediaCapture>;

/** What the SFU lets through, see docs/sfu-protocol.md, "Limits". */
const camera = { width: 640, height: 360, frameRate: 30, maxBitrate: 400_000 };
const screen = { width: 1280, height: 720, frameRate: 15, maxBitrate: 1_000_000 };
/** The best one first. Each is the height that the member reads. */
export const qualities = { camera: [360, 180], screen: [720, 480] } as const;
const lower = { camera: { width: 320, height: 180, maxBitrate: 150_000 }, screen: { width: 854, height: 480, maxBitrate: 400_000 } };

/** The camera that the member chose is not there. Another one never opens instead, because nobody may be filmed by a camera that they did not choose. */
export const CHOSEN_MISSING = "ChosenCameraMissing";
/** Discord does not say which one that is. Nothing opens then either. */
export const CHOICE_UNKNOWN = "ChosenCameraUnknown";

/** `deviceId` is the camera that the member chose in Discord, or undefined if they never chose one. */
export const cameraDevice = (deviceId: () => Promise<string | undefined>): CaptureDevice => ({
    async open(wanted) {
        const id = await deviceId();
        // The member may have left during the search, and then not even the light of the camera may go on.
        if (!wanted()) throw new DOMException("Stopped meanwhile", "AbortError");
        return navigator.mediaDevices.getUserMedia({
            video: {
                width: { ideal: camera.width }, height: { ideal: camera.height }, frameRate: { ideal: camera.frameRate, max: camera.frameRate },
                ...id !== undefined && { deviceId: { exact: id } }
            }
        }).catch(error => {
            if (id !== undefined && (error?.name === "NotFoundError" || error?.name === "OverconstrainedError")) throw new DOMException("The chosen camera is missing", CHOSEN_MISSING);
            throw error;
        });
    },
    async prepare() {}
});

export const screenDevice: CaptureDevice = {
    open: () => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: screen.frameRate } }, audio: false }),
    async prepare(track) {
        // Text has to stay readable, so Chromium gives up frames and not size when the line is slow. Vesktop's picker
        // asks for smooth video unless the member changes it, and that shrank a window of 1228 x 720 to 459 x 270.
        track.contentHint = "text";
        // After Vesktop's picker, which sets a size of its own.
        await track.applyConstraints({
            width: { max: screen.width }, height: { max: screen.height }, frameRate: { max: screen.frameRate }
        }).catch(() => {});
    }
};

function onlyVp8(transceiver: RTCRtpTransceiver) {
    const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs.filter(({ mimeType }) => /\/(?:VP8|rtx)$/i.test(mimeType)) ?? [];
    if (codecs.length) transceiver.setCodecPreferences(codecs);
}

/** The one section of a picture that is sent. Returns how to change its quality, without asking for the picture again. */
export function sendPicture(peer: RTCPeerConnection, source: PictureSource, track: MediaStreamTrack, quality: number) {
    function encoding(height: number) {
        const limit = height === qualities[source][0] ? { camera, screen }[source] : lower[source];
        // A window can be larger than what it was asked for.
        const size = track.getSettings();
        return { maxBitrate: limit.maxBitrate, scaleResolutionDownBy: Math.max(1, (size.width ?? 0) / limit.width, (size.height ?? 0) / limit.height) };
    }
    const transceiver = peer.addTransceiver(track, { direction: "sendonly", sendEncodings: [encoding(quality)] });
    onlyVp8(transceiver);
    const { sender } = transceiver;
    // Chromium takes only parameters that were read after the last change.
    let last: Promise<unknown> = Promise.resolve();
    function change(next: (parameters: RTCRtpSendParameters & { degradationPreference?: string; }) => void) {
        last = last.then(() => {
            const parameters = sender.getParameters();
            next(parameters);
            return sender.setParameters(parameters);
        }).catch(() => {});
    }
    if (source === "screen") change(parameters => { parameters.degradationPreference = "maintain-resolution"; });
    return (height: number) => change(({ encodings }) => { Object.assign(encodings[0], encoding(height)); });
}

/** The one section of a picture that is watched, and its track. */
export function receivePicture(peer: RTCPeerConnection): MediaStreamTrack {
    const transceiver = peer.addTransceiver("video", { direction: "recvonly" });
    onlyVp8(transceiver);
    return transceiver.receiver.track;
}
