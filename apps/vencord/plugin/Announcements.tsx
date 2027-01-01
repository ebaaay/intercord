import { useEffect, useMemo, useState } from "@webpack/common";

import { createAnnouncer } from "./announce";
import type { Member, Message } from "./chat";
import { forumMemberName } from "./memberProfile";
import { messageText, type Names } from "./mentions";

// The list itself is not live: it would also read out older pages, edits and row controls.
export function Announcements({ messages, people, own, names }: { messages?: Message[]; people: Member[]; own: string; names?: Names; }) {
    const [news, setNews] = useState({ count: 0, text: "" });
    const announcer = useMemo(() => createAnnouncer(text => setNews(({ count }) => ({ count: count + 1, text }))), []);
    useEffect(() => () => announcer.stop(), [announcer]);
    useEffect(() => {
        announcer.update(names ? messages?.map(message => ({ ...message, content: message.content && messageText(message, names) })) : messages, own, id => forumMemberName(people, id));
    }, [announcer, messages]);
    // A new key makes a repeated text a new addition.
    return <div className="ic-announcements" aria-live="polite"><span key={news.count}>{news.text}</span></div>;
}
