import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";

import type { Member } from "./chat";
import { MemberAvatar } from "./DiscordMessage";
import type { VoiceCallState } from "./voiceCall";

const MicrophoneSlashIcon = findExportedComponentLazy("MicrophoneSlashIcon");
const HeadphonesSlashIcon = findExportedComponentLazy("HeadphonesSlashIcon");
const VideoIcon = findExportedComponentLazy("VideoIcon");

const ROW = 32, GAP = 4;
/** What the list below a channel takes, for Discord's virtual list. */
export const peopleHeight = (call: VoiceCallState) => call.participants.size ? call.participants.size * ROW + GAP : 0;

// Only whom the host has named to this member, and that is the room of the own call.
// A name that the directory does not have yet stays neutral.
export function VoicePeople({ call, members, name }: { call: VoiceCallState; members: Member[]; name: string; }) {
    const known = new Map(members.map(member => [member.id, member]));
    const people = [...call.participants.values()].map(entry => ({ ...entry, person: known.get(entry.member) }))
        .sort((a, b) => (a.person?.name ?? "").localeCompare(b.person?.name ?? "") || a.member.localeCompare(b.member));
    if (!people.length) return null;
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
    </ul>;
}
