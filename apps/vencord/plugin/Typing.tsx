import { i18n, useEffect, useLayoutEffect, useMemo, useState } from "@webpack/common";

import { messageLive } from "./api";
import type { Member, Message } from "./chat";
import { discordText } from "./discordText";
import { forumMemberName } from "./memberProfile";
import type { Room } from "./room";
import { createTyping } from "./typingMarks";

// Whoever can read the channel sees who is typing. Only those who can post tell
// the others.
export function useTyping({ session, server, channel, liveKey }: Room, canPost: boolean, messages?: Message[]) {
    const self = session?.memberId;
    const api = messages && server.memberTyping && messageLive?.nextTyping && messageLive.sendTyping ? messageLive : undefined;
    const [, render] = useState(0);
    const typing = useMemo(() => api && self && liveKey ? createTyping(self, () => render(count => count + 1)) : undefined,
        [api, self, liveKey, channel.id]);
    useLayoutEffect(() => {
        if (messages) typing?.arrived(messages);
    }, [typing, messages]);
    useEffect(() => {
        if (!api || !typing || !liveKey) return;
        let stopped = false;
        let again: ReturnType<typeof setTimeout>;
        async function follow() {
            try {
                let fresh = true;
                while (!stopped) {
                    const marks = await api!.nextTyping(liveKey!, channel.id, fresh);
                    fresh = false;
                    if (stopped || marks === "closed") break;
                    if (marks === "reset") typing!.clear();
                    else typing!.heard(marks);
                }
            } catch {
                // One failed request must not end the marks for this channel.
                if (!stopped) again = setTimeout(() => void follow(), 5000);
            } finally {
                typing!.clear();
            }
        }
        void follow();
        return () => {
            stopped = true;
            clearTimeout(again);
            typing.clear();
        };
    }, [api, typing, liveKey, channel.id]);
    return {
        typists: typing?.members(),
        typed: () => {
            if (canPost && typing && api && liveKey) api.sendTyping(liveKey, channel.id).catch(() => {});
        }
    };
}

export function Typing({ members, people }: { members: string[]; people: Member[]; }) {
    const [a, b, c, more] = members.slice(0, 4).map(id => forumMemberName(people, id));
    const [hash, english, values] = more ? ["Q8lUnE", "Several people are typing…", {}]
        : c ? ["StKThj", `${a}, ${b}, and ${c} are typing…`, { a, b, c }]
            : b ? ["rB0CUa", `${a} and ${b} are typing…`, { a, b }]
                : ["lJ9sZX", `${a} is typing…`, { a }];
    const text = a && discordText(hash, english, values);
    let rich;
    if (text) try { rich = i18n.intl.format(i18n.t[hash], values); } catch { /* Use the plain sentence. */ }
    return <>
        <div className="ic-typing" aria-hidden>
            {text && <><span className="ic-typing-dots"><span /><span /><span /></span><span className="ic-ellipsis">{rich || text}</span></>}
        </div>
        <span className="ic-announcements" role="status">{text}</span>
    </>;
}
