// What the screens say about cameras and screens in a call. No Discord in here, as in voiceScreen.ts.
import { CHOICE_UNKNOWN, CHOSEN_MISSING } from "./mediaCapture.ts";
import type { PictureProblem, PicturesState } from "./pictures";
import type { PictureSource } from "./voiceSignal";

/** Beside the sentence about the sound, and before anything is shared. */
export const hostSees = "The host can also see a camera or screen that you share.";

export const notAllowed = "You don’t have permission to share video in this channel.";
const onlyOne = { camera: "Only one camera can be on in a channel, and somebody has theirs on.", screen: "Only one screen can be shared in a channel, and somebody is sharing theirs." };
const mine = { camera: "Your camera was turned off because ", screen: "Your screen is no longer shared because " };

function cameraText(error?: string) {
    if (error === "NotAllowedError") return "Discord isn’t allowed to use your camera. Allow it in your system’s settings, then try again.";
    if (error === CHOSEN_MISSING) return "The camera that you chose in Discord wasn’t found, so no camera was turned on. Connect it, or choose another one in Discord’s settings under Voice & Video.";
    if (error === CHOICE_UNKNOWN) return "Intercord can’t tell which camera you chose in Discord, so no camera was turned on.";
    if (error === "NotFoundError" || error === "OverconstrainedError") return "No camera was found. Connect one, then try again.";
    return "Your camera couldn’t be opened. Another app may be using it.";
}

/** Undefined where the member did it or the call itself says it. */
export function describePicture({ source, seat, reason, error }: PictureProblem): string | undefined {
    // Nobody is told that they have closed the picker.
    if (reason === "capture") return source === "camera" ? cameraText(error) : error === "NotAllowedError" || error === "AbortError" ? undefined : "Your screen couldn’t be shared.";
    if (reason === "session" || reason === "leave" || reason === "lost") return undefined;
    if (seat === "watch") {
        if (reason === "full") return "Too many people are watching this already.";
        if (reason === "denied" || reason === "authority") return "You don’t have permission to watch this.";
        return "The connection to this picture was lost.";
    }
    if (reason === "gone") return mine[source] + "it was disconnected.";
    if (reason === "call") return mine[source] + "the call was lost.";
    if (reason === "full") return onlyOne[source];
    if (reason === "denied" || reason === "authority") return notAllowed;
    if (reason === "unsupported") return "This community doesn’t offer cameras and screens in calls.";
    return mine[source] + "the connection was lost.";
}

/** What goes out now, for the panel and for screen readers. Empty if nothing does. */
export function describeShared({ shared }: Pick<PicturesState, "shared">) {
    return [shared.camera?.track && "Your camera is on.", shared.screen?.track && "You’re sharing your screen."].filter(Boolean).join(" ");
}

const on = { camera: "Turn On Camera", screen: "Share Your Screen" }, off = { camera: "Turn Off Camera", screen: "Stop Streaming" };

export const qualityNames = { camera: "Video Quality", screen: "Stream Quality" };

/** The button for one kind, with Discord's words. `refused` says why it does nothing. */
export function pictureButton(source: PictureSource, { shared }: Pick<PicturesState, "shared">, { canStream, connected, taken }: { canStream: boolean; connected: boolean; taken: boolean; }) {
    const active = !!shared[source];
    const refused = active ? undefined : !canStream ? notAllowed : taken ? onlyOne[source] : !connected ? "You can share once you’re connected." : undefined;
    return { label: active ? off[source] : on[source], active, ...refused && { refused } };
}
