import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { useLayoutEffect, useRef } from "@webpack/common";

import { ChannelView, useChannelRecord } from "./ChannelView";
import type { Member } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import { Header, MembersIcon, chat } from "./discordParts";
import { MemberList } from "./MemberList";
import type { Room } from "./room";
import { StageControls, useSteps } from "./StageControls";
import { onStage } from "./stageScreen";
import type { VoiceCallState } from "./voiceCall";
import type { Participant } from "./voiceEngineTypes";
import { canCall, useCallIn } from "./voiceJoin";
import { VoiceControls } from "./VoicePanel";
import { describeCall, hostHears } from "./voiceScreen";

const StageIcon = findExportedComponentLazy("StageIcon");
const MicrophoneSlashIcon = findExportedComponentLazy("MicrophoneSlashIcon");

// Why this member cannot join, if so. A host without stages says nothing about rights.
function obstacle({ server, session, channel }: Room) {
    if (!server.stageChannels) return "This community doesn’t offer stages.";
    if (!canCall) return "Stages work only in the desktop app.";
    if (!session) return "Sign in to this community to join stages.";
    if (!channel.canConnect) return "You don’t have permission to join this stage.";
    return undefined;
}

/** Discord's own icon is only in its stage. */
const Hand = () => <svg className="ic-stage-hand" aria-hidden="true" viewBox="0 0 24 24" width="16" height="16">
    <path fill="currentColor" d="M21 7.5V15a7 7 0 0 1-7 7h-1.4a7 7 0 0 1-5.3-2.4L2.6 14a1.4 1.4 0 0 1 2-2L8 14.6V5.5a1.5 1.5 0 0 1 3 0V11h.7V3.5a1.5 1.5 0 0 1 3 0V11h.7V4.5a1.5 1.5 0 0 1 3 0V12h.6V7.500a1 1 0 0 1 2 0z" />
</svg>;

type Act = ReturnType<typeof useSteps>;

function Person({ entry, person, call, steps, speaker }: {
    entry: Participant; person?: Member; call: VoiceCallState; steps: Act; speaker?: boolean;
}) {
    const { member } = entry, silent = entry.muted || entry.deafened;
    const own = member === call.place?.memberId, moderates = !!call.place?.stage?.canModerate && call.phase === "connected" && !own;
    const raised = !!call.stage?.hands.includes(member), invited = !!call.stage?.invited.includes(member);
    const speaking = speaker && !silent && call.speaking.has(member);
    const name = person?.name ?? "Someone", target = { member, ...person?.discordId && { discordId: person.discordId } };
    const button = (label: string, step: "invite" | "back") => <Button type="button" size="small" variant="secondary" disabled={steps.busy}
        aria-label={`${label}: ${name}`} onClick={() => void steps.act({ do: step, ...target })}>{label}</Button>;
    return <li className={classes("ic-stage-person", speaking && "ic-voice-speaking")}>
        <span className="ic-voice-avatar">{person && <MemberAvatar member={person} size={speaker ? 80 : 48} />}</span>
        <span className="ic-stage-name">
            <bdi className="ic-ellipsis">{name}</bdi>
            {speaker && silent && <MicrophoneSlashIcon size="xs" color="currentColor" aria-hidden />}
            {raised && <Hand />}
        </span>
        <span className="ic-announcements">{speaking && ", speaking"}{speaker && silent && ", muted"}{raised && ", wants to speak"}</span>
        {invited && <span className="ic-stage-note">Invited to speak</span>}
        {moderates && <span className="ic-stage-buttons">
            {speaker ? button("Move to Audience", "back") : invited ? button("Withdraw Invitation", "back") : button("Invite to Speak", "invite")}
            {raised && button("Dismiss", "back")}
        </span>}
    </li>;
}

/** Hands first and in their order, because a moderator decides about them in that order. */
function ordered(audience: Participant[], hands: readonly string[], names: Map<string, Member>) {
    const place = (member: string) => hands.includes(member) ? hands.indexOf(member) : hands.length;
    const name = (member: string) => names.get(member)?.name ?? "";
    return audience.toSorted((a, b) => place(a.member) - place(b.member) || name(a.member).localeCompare(name(b.member)) || a.member.localeCompare(b.member));
}

export function StagePeople({ call, members }: { call: VoiceCallState; members: Member[]; }) {
    const steps = useSteps();
    const known = new Map(members.map(member => [member.id, member]));
    const { speakers, audience } = onStage(call);
    const hands = call.stage?.hands ?? [];
    const group = (title: string, people: Participant[], speaker?: boolean) => <section className="ic-stage-group" aria-label={title}>
        <h2>{title} — {people.length}</h2>
        {people.length > 0 && <ul className={speaker ? "ic-stage-speakers" : "ic-stage-audience"}>
            {ordered(people, speaker ? [] : hands, known).map(entry =>
                <Person key={entry.member} entry={entry} person={known.get(entry.member)} call={call} steps={steps} speaker={speaker} />)}
        </ul>}
        {speaker && !people.length && <p>Nobody is speaking yet.</p>}
    </section>;
    return <>
        {group("Speakers", speakers, true)}
        {group("Audience", audience)}
        {steps.said && <p role="status" className="ic-stage-said">{steps.said}</p>}
    </>;
}

export function StageConversation({ room, accountId, join, expanded, toggle, restoreAdmissionFocus }: {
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
        <Header.ChannelIcon icon={StageIcon} />
        <Header.Title wrapperClassName="ic-channel-title"><bdi ref={titleText} className="ic-ellipsis">{channel.name}</bdi></Header.Title>
        {channel.topic && <bdi className="ic-topic ic-ellipsis" title={channel.topic}>{channel.topic}</bdi>}
    </Header>;
    const running = !!call && call.phase !== "idle";
    const state = call && describeCall(call);
    const refused = running ? undefined : obstacle(room);
    return <ChannelView record={record} header={header}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />}
        chat={<div className={chat.chatContent} role="region" aria-label={channel.name + " (stage channel)"}>
            <div className={classes("ic-voice-view", running && "ic-stage-view")}>
                {channel.topic && <p className="ic-stage-topic"><bdi>{channel.topic}</bdi></p>}
                <div role="status">
                    {state && <strong className={"ic-voice-" + state.tone}>{state.title}</strong>}
                    {state?.problem && <p>{state.problem}</p>}
                    {refused && <p>{refused}</p>}
                </div>
                {!refused && <p>{hostHears}{!running && " You join in the audience, and nobody hears you there."}</p>}
                {running ? <>
                    <StagePeople call={call} members={server.members} />
                    <StageControls call={call} />
                    <VoiceControls muted={call.muted} deafened={call.deafened} listening={call.seat === "listen"} stage />
                </> : !refused && <Button onClick={join}>Join Stage</Button>}
            </div>
        </div>} />;
}
