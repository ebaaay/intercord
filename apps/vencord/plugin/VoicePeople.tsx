import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";

import type { Member } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import { onStage } from "./stageScreen";
import type { VoiceCallState } from "./voiceCall";

const MicrophoneSlashIcon = findExportedComponentLazy("MicrophoneSlashIcon");
const HeadphonesSlashIcon = findExportedComponentLazy("HeadphonesSlashIcon");
const VideoIcon = findExportedComponentLazy("VideoIcon");

const ROW = 32, GAP = 4;
/** What the list below a channel takes, for Discord's virtual list. */
export function peopleHeight(call: VoiceCallState) {
    if (!call.place?.stage) return call.participants.size ? call.participants.size * ROW + GAP : 0;
    const { speakers, audience } = onStage(call);
    return (speakers.length + (audience.length ? 1 : 0)) * ROW + GAP;
}

// Only whom the host has named to this member, and that is the room of the own call.
// A name that the directory does not have yet stays neutral.
export function VoicePeople({ call, members, name }: { call: VoiceCallState; members: Member[]; name: string; }) {
    const known = new Map(members.map(member => [member.id, member]));
    // As in Discord, a stage lists its speakers and counts the others.
    const listeners = call.place?.stage ? onStage(call).audience.length : 0;
    const people = (call.place?.stage ? onStage(call).speakers : [...call.participants.values()]).map(entry => ({ ...entry, person: known.get(entry.member) }))
        .sort((a, b) => (a.person?.name ?? "").localeCompare(b.person?.name ?? "") || a.member.localeCompare(b.member));
    if (!people.length && !listeners) return null;
    return <ul className="ic-voice-people" aria-label={"In " + name}>
        {people.map(({ member, person, muted, deafened, camera, screen }) => {
            const silent = muted || deafened;
            const speaking = !silent && call.speaking.has(member);
            return <li key={member} className={classes(speaking && "ic-voice-speaking")}>
                <span className="ic-voice-avatar">{person && <MemberAvatar member={person} size={24} />}</span>
                <bdi className="ic-ellipsis">{person?.name ?? "Someone"}</bdi>
                <span className="ic-announcements">{speaking && ", speaking"}{silent && ", muted"}{deafened && ", deafened"}{camera && ", camera on"}{screen && ", sharing their screen"}</span>
                {screen && <span className="ic-voice-live" aria-hidden>Live</span>}
                {camera && <VideoIcon size="xs" color="currentColor" aria-hidden />}
                {silent && <MicrophoneSlashIcon size="xs" color="currentColor" aria-hidden />}
                {deafened && <HeadphonesSlashIcon size="xs" color="currentColor" aria-hidden />}
            </li>;
        })}
        {listeners > 0 && <li key="audience" className="ic-stage-count">{listeners} listening</li>}
    </ul>;
}
