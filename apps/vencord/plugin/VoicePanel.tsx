import "./voice.css";

import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { Tooltip, useLayoutEffect } from "@webpack/common";
import type { ReactNode } from "react";

import { voice } from "./voice";
import { panelShown, useVoiceCall } from "./voiceJoin";
import { returnToCall } from "./voiceReturn";
import { describeCall, hostHears, soundsMuted, toggleDeafened, toggleMuted } from "./voiceScreen";

const MicrophoneIcon = findExportedComponentLazy("MicrophoneIcon");
const MicrophoneSlashIcon = findExportedComponentLazy("MicrophoneSlashIcon");
const HeadphonesIcon = findExportedComponentLazy("HeadphonesIcon");
const HeadphonesSlashIcon = findExportedComponentLazy("HeadphonesSlashIcon");

// Discord's own "Voice Connected" is in this section too, above the account.
export const voicePanelPatch = {
    find: '"--custom-app-panels-height"',
    replacement: {
        match: /("--custom-app-panels-height".{0,600}?containerRef:\i,children:\[)/,
        replace: "$1$self.renderVoicePanel(),"
    }
};

function Control({ label, pressed, danger, onClick, children }: {
    label: string; pressed?: boolean; danger?: boolean; onClick: () => void; children: ReactNode;
}) {
    return <Tooltip text={label}>
        {props => <button {...props} type="button" className={classes("ic-voice-control", (pressed || danger) && "ic-voice-off")}
            aria-label={label} onClick={() => { props.onClick?.(); onClick(); }}>{children}</button>}
    </Tooltip>;
}

/** Mute, deafen and disconnect, for the panel and for the channel's own view. */
export function VoiceControls({ muted, deafened, listening }: { muted: boolean; deafened: boolean; listening: boolean; }) {
    if (!voice) return null;
    const call = voice;
    const silent = soundsMuted({ muted, deafened });
    const Microphone = silent ? MicrophoneSlashIcon : MicrophoneIcon;
    const Headphones = deafened ? HeadphonesSlashIcon : HeadphonesIcon;
    return <div className="ic-voice-controls" role="group" aria-label="Call controls">
        {!listening && <Control label={silent ? "Unmute" : "Mute"} pressed={silent} onClick={() => toggleMuted(call)}>
            <Microphone size="sm" color="currentColor" aria-hidden />
        </Control>}
        <Control label={deafened ? "Undeafen" : "Deafen"} pressed={deafened} onClick={() => toggleDeafened(call)}>
            <Headphones size="sm" color="currentColor" aria-hidden />
        </Control>
        <Control label="Disconnect" danger onClick={() => call.leave()}>
            {/* Discord loads its own only with a server. */}
            <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18">
                <path fill="currentColor" d="M2 12.5c5.5-5.3 14.5-5.3 20 0l-2.6 3.3-4.1-1.8v-2.6a12 12 0 0 0-6.6 0V14l-4.1 1.8z" />
            </svg>
        </Control>
    </div>;
}

// Stays while any other server or community is open. The sign-in ends the call, not the view.
export function VoicePanel() {
    useLayoutEffect(panelShown, []);
    const call = useVoiceCall();
    if (!call) return null;
    const { place, phase, muted, deafened, seat } = call;
    const { title, tone, problem } = describeCall(call);
    return <section className="ic-voice-panel" aria-label="Intercord voice call">
        <div role="status">
            <strong className={"ic-voice-" + tone}>{title}</strong>
            {problem && <p>{problem}</p>}
        </div>
        <button type="button" className="ic-voice-place" onClick={() => returnToCall(place)}
            aria-label={`${place.channelName} / ${place.communityName}, go to channel`}>
            {/* Each on its own, so that no name can hide or move the other. */}
            <bdi className="ic-ellipsis">{place.channelName}</bdi><span>{" / "}</span><bdi className="ic-ellipsis">{place.communityName}</bdi>
        </button>
        {phase === "idle"
            ? <button type="button" className="ic-voice-dismiss" onClick={() => voice?.leave()}>Dismiss</button>
            : <>
                <p className="ic-voice-note">{hostHears}{seat === "listen" && " You can only listen here."}</p>
                <VoiceControls muted={muted} deafened={deafened} listening={seat === "listen"} />
            </>}
    </section>;
}
