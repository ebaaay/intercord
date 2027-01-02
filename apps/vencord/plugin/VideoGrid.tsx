import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { useLayoutEffect, useRef } from "@webpack/common";

import type { Member } from "./chat";
import { sources } from "./pictures";
import { pictures } from "./voice";
import type { VoiceCallState, VoicePlace } from "./voiceCall";
import { usePictures } from "./voiceJoin";
import type { PictureSource } from "./voiceSignal";

function Picture({ track, mirrored }: { track: MediaStreamTrack; mirrored?: boolean; }) {
    const video = useRef<HTMLVideoElement>(null);
    useLayoutEffect(() => {
        const element = video.current;
        if (!element) return;
        element.srcObject = new MediaStream([track]);
        void element.play().catch(() => {});
        return () => { element.srcObject = null; };
    }, [track]);
    return <video ref={video} className={classes(mirrored && "ic-video-mirrored")} muted autoPlay playsInline aria-hidden />;
}

const waits = { asking: "Waiting for your choice", starting: "Connecting", reconnecting: "Reconnecting", live: undefined } as const;

function Tile({ source, name, own, track, phase, children }: {
    source: PictureSource; name: string; own?: boolean; track?: MediaStreamTrack; phase?: keyof typeof waits; children: React.ReactNode;
}) {
    const wait = phase && waits[phase];
    return <figure className="ic-video-tile" aria-label={own ? "Your " + source : `${name}’s ${source}`}>
        {track && <Picture track={track} mirrored={own && source === "camera"} />}
        <figcaption>
            <span><bdi className="ic-ellipsis">{own ? "You" : name}</bdi>{source === "screen" ? " · Screen" : " · Camera"}</span>
            {wait && <span role="status">{wait}</span>}
            <span className="ic-video-actions">{children}</span>
        </figcaption>
    </figure>;
}

function fullScreen(event: React.MouseEvent<HTMLElement>) {
    if (document.fullscreenElement) return void document.exitFullscreen().catch(() => {});
    void event.currentTarget.closest("figure")?.requestFullscreen().catch(() => {});
}

// Nobody receives a picture before they ask for it, also not a camera.
export function VideoGrid({ call, members }: { call: VoiceCallState & { place: VoicePlace; }; members: Member[]; }) {
    const { shared, watched } = usePictures();
    if (!pictures || !call.pictures) return null;
    const { stopSharing, watch, stopWatching } = pictures;
    const tiles = [...sources].reverse().map(source => {
        const own = shared[source];
        if (own) return <Tile key={source} source={source} name="" own track={own.track} phase={own.phase}>
            <Button size="small" variant="secondary" onClick={() => stopSharing(source)}>{source === "screen" ? "Stop Streaming" : "Turn Off Camera"}</Button>
        </Tile>;
        const shown = [...call.participants.values()].find(entry => entry[source] && entry.member !== call.place.memberId);
        if (!shown) return undefined;
        const name = members.find(({ id }) => id === shown.member)?.name ?? "Someone", mine = watched[source];
        return <Tile key={source} source={source} name={name} track={mine?.track} phase={mine?.phase}>
            {mine && <Button size="small" variant="secondary" onClick={fullScreen}>Full Screen</Button>}
            {/* One button for both, so that the keyboard stays on it. */}
            <Button size="small" variant={mine ? "secondary" : "primary"} onClick={() => mine ? stopWatching(source) : void watch(source)}>
                {mine ? "Stop Watching" : source === "screen" ? "Watch Stream" : "Watch Camera"}
            </Button>
        </Tile>;
    }).filter(Boolean);
    return tiles.length ? <div className="ic-video-grid">{tiles}</div> : null;
}
