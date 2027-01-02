import { Button } from "@components/Button";
import { findExportedComponentLazy } from "@webpack";
import { useLayoutEffect, useRef } from "@webpack/common";

import { ChannelView, useChannelRecord } from "./ChannelView";
import { MemberList } from "./MemberList";
import { Header, MembersIcon, chat } from "./discordParts";
import { PictureControls } from "./PictureControls";
import { hostSees } from "./pictureScreen";
import type { Room } from "./room";
import { VideoGrid } from "./VideoGrid";
import { canCall, canShare, useCallIn } from "./voiceJoin";
import { VoiceControls } from "./VoicePanel";
import { VoicePeople } from "./VoicePeople";
import { describeCall, hostHears } from "./voiceScreen";

const VoiceIcon = findExportedComponentLazy("VoiceNormalIcon");

// Why this member cannot join, if so. A host without voice says nothing about rights.
function obstacle({ server, session, channel }: Room) {
    if (!server.voiceChat) return "This community doesn’t offer voice calls.";
    if (!canCall) return "Voice calls work only in the desktop app.";
    if (!session) return "Sign in to this community to join voice channels.";
    if (!channel.canConnect) return "You don’t have permission to join this voice channel.";
    return undefined;
}

export function VoiceConversation({ room, accountId, join, expanded, toggle, restoreAdmissionFocus }: {
    room: Room;
    accountId: string;
    join: () => void;
    expanded: boolean;
    toggle: () => void;
    restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    const { channel, server, ids } = room;
    const here = useCallIn(accountId, room.address);
    const call = here?.place.channelId === channel.id ? here : undefined;
    const record = useChannelRecord(channel, ids);
    const titleText = useRef<HTMLElement>(null);
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={
        <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
            aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
    }>
        <Header.ChannelIcon icon={VoiceIcon} />
        <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
        {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
    </Header>;
    const running = !!call && call.phase !== "idle";
    const state = call && describeCall(call);
    const refused = running ? undefined : obstacle(room);
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />}
        chat={<div className={chat.chatContent} role="region" aria-label={channel.name + " (voice channel)"}>
            <div className="ic-voice-view">
                <div role="status">
                    {state && <strong className={"ic-voice-" + state.tone}>{state.title}</strong>}
                    {state?.problem && <p>{state.problem}</p>}
                    {refused && <p>{refused}</p>}
                </div>
                {!refused && <p>{hostHears}{!channel.canSpeak && " You can only listen here."}
                    {!running && server.voiceChatV2 && channel.canStream && canShare() && " " + hostSees}</p>}
                {running ? <>
                    <VideoGrid call={call} members={server.members} />
                    <VoicePeople call={call} members={server.members} name={channel.name} />
                    <PictureControls call={call} view />
                    <VoiceControls muted={call.muted} deafened={call.deafened} listening={call.seat === "listen"} />
                </> : !refused && <Button onClick={join}>Join Voice</Button>}
            </div>
        </div>} />;
}
