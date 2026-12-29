import { useLayoutEffect, useRef } from "@webpack/common";

import { ChannelView, useChannelRecord } from "./ChannelView";
import { MemberList } from "./MemberList";
import { Header, TextIcon, MembersIcon, chat } from "./discordParts";
import type { Room } from "./room";

export function VoiceConversation({ room, expanded, toggle, restoreAdmissionFocus }: {
    room: Room;
    expanded: boolean;
    toggle: () => void;
    restoreAdmissionFocus?: (title: HTMLElement | null) => void;
}) {
    const { channel, server, ids } = room;
    const record = useChannelRecord(channel, ids);
    const titleText = useRef<HTMLElement>(null);
    useLayoutEffect(() => { restoreAdmissionFocus?.(titleText.current); }, [restoreAdmissionFocus]);
    const header = <Header className={chat.title} aria-label={channel.name} toolbar={
        <Header.Icon icon={MembersIcon} selected={expanded} onClick={toggle}
            aria-expanded={expanded} tooltip={expanded ? "Hide Member List" : "Show Member List"} />
    }>
        <Header.ChannelIcon icon={TextIcon} />
        <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
        {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
    </Header>;
    const admission = channel.canConnect === true
        ? channel.canSpeak === true ? "You can join and publish audio when voice transport is available."
            : "You can join and listen when voice transport is available."
        : "You do not have permission to join this voice room.";
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />}
        chat={<div className={chat.chatContent} role="region" aria-label={channel.name + " (voice channel)"}><div className="ic-status" role="status">{admission} Voice transport is not connected in this client yet.</div></div>} />;
}
