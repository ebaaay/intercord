import { findComponentByCodeLazy } from "@webpack";
import { ScrollerAuto, TextInput, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ComponentType } from "react";

import { forum as ForumApi } from "./api";
import { ChannelView } from "./ChannelView";
import { Composer } from "./Composer";
import type { Message } from "./chat";
import { chat } from "./discordParts";
import { discordText } from "./discordText";
import { type Draft, NoRoom, refusedByHost } from "./draft";
import { type ForumThread, forumTitle } from "./forum";
import { Choice } from "./Invites";
import { MemberList } from "./MemberList";
import { forumMemberName } from "./memberProfile";
import { mentionWire, messageText } from "./mentions";
import { createThread, ThreadIcon } from "./MessageThread";
import { unlessLimited } from "./rateLimit";
import { closingChoices, hideAfter } from "./threadClosing";
import { mayStartPrivate, mayStartPublic } from "./threadRights";
import { ThreadHeader, useThreadRoom, type ThreadViewProps } from "./ThreadConversation";

const Checkbox: ComponentType<{ checked: boolean; disabled?: boolean; label: string; onChange: (checked: boolean) => void; }> = findComponentByCodeLazy('"data-mana-component":"checkbox"');

export interface NewThread { name: string; isPrivate: boolean; autoArchive: number; }
// The message that a thread starts from, and the name that it gets without another.
export interface ThreadSource { message: Message; name: string; }

// Another title or kind makes it another thread, so an earlier attempt can't be repeated.
function another({ failedNonce: _nonce, refused: _refused, ...draft }: Draft): Draft {
    return draft;
}

// Discord's form for a thread, with or without a message of the channel.
export function ThreadCreate({ room, expanded, toggle, back, draft, update, form, change, created, source }: ThreadViewProps & {
    source?: ThreadSource;
    form: NewThread; change: (form: Partial<NewThread>) => void; created: (thread: ForumThread) => void;
}) {
    const { address, server, channel, session, ids } = room;
    const label = discordText("Nb2/RE", "New Thread");
    const maySecret = mayStartPrivate(server, channel), mayOpen = mayStartPublic(server, channel);
    // Who may start only private ones gets the box ticked. Losing the right to private
    // ones never makes the thread public.
    const { name } = form, isPrivate = !source && (form.isPrivate || maySecret && !mayOpen);
    const { room: place, record } = useThreadRoom(room, "thread:new", label, isPrivate ? maySecret : mayOpen);
    // What was written while the box was ticked stays private, also if other rights come.
    useLayoutEffect(() => {
        if (!isPrivate || form.isPrivate) return;
        change({ isPrivate: true });
        update(another);
    }, [isPrivate, form.isPrivate]);
    // The message box may still send with a function from before the last change.
    const latest = useRef(form);
    latest.current = { ...form, isPrivate };
    const [error, setError] = useState<string>();
    const [problem, setProblem] = useState<string>();
    const field = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => { field.current?.focus(); }, []);
    const { sending } = draft;

    function check() {
        try {
            forumTitle(name.trim() || source?.name);
            return true;
        } catch {
            setError(name.trim() ? "Use at most 100 visible characters." : discordText("uXA573", "Thread Name is required"));
            field.current?.focus();
            return false;
        }
    }
    async function send({ text, picked }: Draft, nonce: string) {
        setProblem(undefined);
        const { name, autoArchive } = latest.current, isPrivate = !source && latest.current.isPrivate;
        const visibility = isPrivate ? "private" as const : "public" as const;
        try {
            const result = unlessLimited(await ForumApi!.forumPost(address, server.origin, server.id, channel.id,
                { nonce, title: name.trim() || source?.name || "", tags: [], content: mentionWire(text, picked), visibility, ...source && { source: source.message.id },
                    ...server.threadAutoArchive && { autoArchive } }, session?.visit));
            // Nobody can start this thread any more, so the text only waits to be copied.
            if (result === "taken" || result === "missing") {
                setProblem(result === "taken" ? "This message already has a thread. Go back to open it." : "Original message was deleted.");
                throw new NoRoom();
            }
            if (result === "full") {
                setProblem(isPrivate ? "You have the most open private threads that this channel allows. Close one of them first."
                    : discordText("P0wT5S", "This server has reached the maximum number of active threads. Free up space by archiving a thread."));
                throw new NoRoom();
            }
            created(result.thread);
        } catch (error) {
            session?.check();
            if (!(error instanceof NoRoom) && refusedByHost(error)) setProblem(isPrivate ? "You don’t have permission to create private threads here."
                : "You don’t have permission to create public threads here.");
            throw error;
        }
    }
    return <ChannelView record={record} header={<ThreadHeader room={room} title={label} icon={ThreadIcon} {...{ back, expanded, toggle }} />}
        members={expanded && <MemberList channel={record} ids={ids} find={() => {}} people={server.members} />}
        chat={<div className={chat.chatContent} role="region" aria-label={createThread()}>
            <ScrollerAuto className="ic-forum-scroller ic-scroller">
                <div className="ic-thread-form" inert={!!sending}>
                    {source && <blockquote className="ic-thread-source">
                        <strong><bdi>{forumMemberName(server.members, source.message.authorId)}</bdi></strong> <bdi>{messageText(source.message, place.names)}</bdi>
                    </blockquote>}
                    <TextInput label={source ? discordText("JPvIiL", "Thread Name (Optional)") : discordText("j3XWjD", "Thread Name")} placeholder={source?.name ?? label} value={name} maxLength={100} error={error} dir="auto"
                        inputRef={(node: HTMLInputElement | null) => { field.current = node; }} onChange={(next: string) => {
                            change({ name: next });
                            setError(undefined);
                            update(another);
                        }} />
                    {!source && (maySecret || isPrivate) && <div role="group" aria-label={discordText("F1zyvU", "Private Thread")}>
                        <span className="ic-poll-label" aria-hidden>{discordText("F1zyvU", "Private Thread")}</span>
                        <Checkbox checked={isPrivate} disabled={!mayOpen} label={discordText("TRPp3g", "Only people you invite and moderators can see")} onChange={next => {
                            change({ isPrivate: next });
                            setProblem(undefined);
                            update(another);
                        }} />
                        {isPrivate && <p className="ic-thread-sub">{discordText("EWXycz", "You can invite new people by @mentioning them.")}</p>}
                    </div>}
                    {server.threadAutoArchive && <Choice label={hideAfter()} options={closingChoices()} value={form.autoArchive} disabled={!!sending} change={autoArchive => {
                        change({ autoArchive });
                        update(another);
                    }} />}
                </div>
            </ScrollerAuto>
            {problem && <div className="ic-status" role="alert">{problem}</div>}
            <Composer room={place} place={`"${name.trim() || source?.name || label}"`} people={server.members} draft={draft} update={update} send={send} sent={() => {}} check={check} />
        </div>} />;
}
