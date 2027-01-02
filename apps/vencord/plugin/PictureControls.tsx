import { findExportedComponentLazy } from "@webpack";

import { qualities } from "./mediaCapture";
import { describePicture, describeShared, hostSees, pictureButton, qualityNames } from "./pictureScreen";
import { sources } from "./pictures";
import { pictures } from "./voice";
import type { VoiceCallState, VoicePlace } from "./voiceCall";
import { Control } from "./VoiceControl";
import { canShare, usePictures } from "./voiceJoin";

const icons = { camera: findExportedComponentLazy("VideoIcon"), screen: findExportedComponentLazy("ScreenArrowIcon") };

/** Camera and screen of this member, for the panel and, with `view` and the quality, for the channel's own view. */
export function PictureControls({ call, view }: { call: VoiceCallState & { place: VoicePlace; }; view?: boolean; }) {
    const state = usePictures();
    if (!pictures || !call.pictures) return null;
    const { share, stopSharing, setQuality } = pictures;
    const problem = state.problem && describePicture(state.problem), said = problem && <p role="status">{problem}</p>;
    // Whoever can only watch also has to read why that failed.
    if (!canShare()) return said || null;
    return <>
        <p className="ic-voice-note">{hostSees}</p>
        {/* Once, so not in the channel's view. Always there, because screen readers only hear a change. */}
        {!view && <p className="ic-voice-sharing" role="status">{describeShared(state)}</p>}
        <div className="ic-voice-controls" role="group" aria-label="Camera and screen">
            {sources.map(source => {
                const taken = [...call.participants.values()].some(entry => entry[source] && entry.member !== call.place.memberId);
                const { label, active, refused } = pictureButton(source, state, { canStream: !!call.place.canStream, connected: call.phase === "connected", taken });
                const Icon = icons[source];
                return <Control key={source} label={label} on={active} refused={refused} onClick={() => active ? stopSharing(source) : void share(source)}>
                    <Icon size="sm" color="currentColor" aria-hidden />
                </Control>;
            })}
        </div>
        {view && <div className="ic-video-quality">
            {sources.map(source => <label key={source}>{qualityNames[source]}{" "}
                <select value={state.quality[source]} onChange={event => setQuality(source, Number(event.currentTarget.value))}>
                    {qualities[source].map(height => <option key={height} value={height}>{height}p</option>)}
                </select>
            </label>)}
        </div>}
        {said}
    </>;
}
