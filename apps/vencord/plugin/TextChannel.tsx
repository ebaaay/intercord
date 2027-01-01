import { useLayoutEffect, useRef, useState } from "@webpack/common";

import { privateThreads } from "./api";
import { type ConversationProps, Conversation } from "./Conversation";
import type { ForumThread } from "./forum";
import { focusView } from "./rowFocus";
import { ThreadsButton } from "./ThreadList";
import { ThreadConversation } from "./ThreadConversation";

// A text or announcement channel, or one of its threads in place of it, as in
// Discord's full view. The host watches one of both for a client as well.
export function TextChannel(props: ConversationProps) {
    const { room } = props, { channel, server, session, covered } = room;
    const enabled = !!privateThreads && !!session && !!server.privateThreads && channel.type === "text";
    const [open, setOpen] = useState<ForumThread>();
    const shown = enabled ? open : undefined;
    const view = useRef<HTMLElement | null>(null);
    const focusButton = useRef(false);
    useLayoutEffect(() => {
        if (!covered) return;
        covered.current = !!shown;
        return () => { covered.current = false; };
    }, [covered, !!shown]);
    // A thread that closes by itself takes the focus with it.
    const was = useRef(shown);
    useLayoutEffect(() => {
        const left = was.current && !shown;
        was.current = shown;
        if (shown) view.current = document.querySelector(".ic-community");
        else if (left) {
            const restore = () => { if (document.activeElement === document.body) focusView(view.current); };
            restore();
            // A menu of the thread closes a moment later and had the focus until then.
            const frame = requestAnimationFrame(restore);
            return () => cancelAnimationFrame(frame);
        }
    }, [shown]);
    function back() {
        focusButton.current = true;
        setOpen(undefined);
    }
    if (shown) return <ThreadConversation key={shown.id} room={room} opened={shown} expanded={props.expanded} toggle={props.toggle} back={back}
        lost={() => setOpen(undefined)} />;
    return <Conversation {...props} threads={enabled && <ThreadsButton room={room} open={setOpen} focused={focusButton} />} />;
}
