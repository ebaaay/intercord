import { useLayoutEffect, useRef, useState } from "@webpack/common";

import { privateThreads } from "./api";
import { type ConversationProps, Conversation } from "./Conversation";
import type { Draft, DraftChange } from "./draft";
import type { ForumThread } from "./forum";
import { focusView } from "./rowFocus";
import { ThreadsButton } from "./ThreadList";
import { ThreadConversation } from "./ThreadConversation";
import { mayStartPrivate, mayStartPublic } from "./threadRights";
import { type NewThread, ThreadCreate, type ThreadSource } from "./ThreadCreate";
import { mentionNames } from "./mentions";
import { threadName } from "./MessageThread";
import { DEFAULT_MINUTES } from "./threadClosing";
import { only } from "./threadNews";

const blank: NewThread = { name: "", isPrivate: false, autoArchive: DEFAULT_MINUTES };
const changed = (draft: Draft, change: DraftChange) => typeof change === "function" ? change(draft) : change;

// A text or announcement channel, or one of its threads in place of it, as in
// Discord's full view. The host watches one of both for a client as well.
export function TextChannel(props: ConversationProps) {
    const { room } = props, { channel, server, session, covered, leaveThread } = room;
    const enabled = !!privateThreads && !!session && (channel.type === "announcement" ? !!server.messageThreads : !!server.privateThreads && channel.type === "text");
    const [open, setOpen] = useState<ForumThread | ThreadSource | "new">();
    // Kept while the channel is open, so that going back loses no text.
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    // With its text: a text for a private thread must not come back in a public form.
    // Each message that a thread starts from has its own.
    const [forms, setForms] = useState<Record<string, NewThread>>({});
    const shown = enabled ? open : undefined;
    const view = useRef<HTMLElement | null>(null);
    const focusButton = useRef(false);
    const update = (id: string, change: DraftChange) => setDrafts(old => {
        const before = old[id] ?? { text: "" }, next = changed(before, change);
        return next === before ? old : { ...old, [id]: next };
    });
    const forget = (id: string) => setDrafts(({ [id]: _gone, ...rest }) => rest);
    useLayoutEffect(() => {
        if (!covered) return;
        covered.current = !!shown;
        return () => { covered.current = false; };
    }, [covered, !!shown]);
    useLayoutEffect(() => {
        if (!leaveThread) return;
        leaveThread.current = () => setOpen(undefined);
        return () => { leaveThread.current = () => {}; };
    }, [leaveThread]);
    // Whatever is new in an open thread is on the screen.
    const reading = typeof shown === "object" && "id" in shown ? shown.id : undefined;
    const fresh = reading !== undefined && room.threadNews?.has(reading);
    useLayoutEffect(() => { if (fresh) room.readThreads?.(news => only(news, id => id !== reading)); }, [fresh, reading]);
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
    if (shown === "new" || shown && "message" in shown) {
        const source = shown === "new" ? undefined : shown, place = source?.message.id ?? "new";
        return <ThreadCreate key={place} room={room} expanded={props.expanded} toggle={props.toggle} back={back} source={source}
            draft={drafts[place] ?? { text: "" }} update={change => update(place, change)} form={forms[place] ?? blank}
            change={next => setForms(old => ({ ...old, [place]: { ...old[place] ?? blank, ...next } }))}
            created={thread => {
                setForms(({ [place]: _done, ...rest }) => rest);
                forget(place);
                // Whoever went on meanwhile stays there.
                setOpen(current => current === shown ? thread : current);
            }} />;
    }
    if (shown) return <ThreadConversation key={shown.id} room={room} opened={shown} expanded={props.expanded} toggle={props.toggle} back={back}
        draft={drafts[shown.id] ?? { text: "" }} update={change => update(shown.id, change)}
        lost={() => {
            forget(shown.id);
            setOpen(undefined);
        }} />;
    const mayOpen = mayStartPublic(server, channel);
    return <Conversation {...props} threads={enabled && <ThreadsButton room={room} open={setOpen} focused={focusButton}
        create={channel.type === "text" && (mayOpen || mayStartPrivate(server, channel)) ? () => setOpen("new") : undefined} />}
        messageThreads={enabled && server.messageThreads ? {
            open: setOpen, start: mayOpen ? message => setOpen({ message, name: threadName(message, mentionNames(server, session?.memberId, room.emoji)) }) : undefined
        } : undefined} />;
}
