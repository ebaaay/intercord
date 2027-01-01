import { findComponentByCodeLazy } from "@webpack";
import { ScrollerAuto, TextInput, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ComponentType } from "react";

import { forum as ForumApi } from "./api";
import { ChannelView } from "./ChannelView";
import { Composer } from "./Composer";
import { chat } from "./discordParts";
import { discordText } from "./discordText";
import { type Draft, NoRoom, refusedByHost } from "./draft";
import { type ForumThread, forumTitle } from "./forum";
import { MemberList } from "./MemberList";
import { mentionWire } from "./mentions";
import { unlessLimited } from "./rateLimit";
import { ThreadHeader, useThreadRoom, type ThreadViewProps } from "./ThreadConversation";
import { ThreadIcon } from "./ThreadList";

const Checkbox: ComponentType<{ checked: boolean; label: string; onChange: (checked: boolean) => void; }> = findComponentByCodeLazy('"data-mana-component":"checkbox"');

export interface NewThread { name: string; isPrivate: boolean; }

// Another title or kind makes it another thread, so an earlier attempt can't be repeated.
function another({ failedNonce: _nonce, refused: _refused, ...draft }: Draft): Draft {
    return draft;
}

// Discord's form for a thread that starts without a message of the channel.
export function ThreadCreate({ room, expanded, toggle, back, draft, update, form, change, created }: ThreadViewProps & {
    form: NewThread; change: (form: Partial<NewThread>) => void; created: (thread: ForumThread) => void;
}) {
    const { address, server, channel, session, ids } = room;
    const label = discordText("Nb2/RE", "New Thread");
    const { room: place, record } = useThreadRoom(room, "thread:new", label);
    const { name, isPrivate } = form;
    // The message box may still send with a function from before the last change.
    const latest = useRef(form);
    latest.current = form;
    const [error, setError] = useState<string>();
    const [problem, setProblem] = useState<string>();
    const field = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => { field.current?.focus(); }, []);
    const { sending } = draft;

    function check() {
        try {
            forumTitle(name.trim());
            return true;
        } catch {
            setError(name.trim() ? "Use at most 100 visible characters." : discordText("uXA573", "Thread Name is required"));
            field.current?.focus();
            return false;
        }
    }
    async function send({ text, picked }: Draft, nonce: string) {
        setProblem(undefined);
        const { name, isPrivate } = latest.current;
        const visibility = isPrivate ? "private" as const : "public" as const;
        try {
            const result = unlessLimited(await ForumApi!.forumPost(address, server.origin, server.id, channel.id,
                { nonce, title: name.trim(), tags: [], content: mentionWire(text, picked), visibility }, session?.visit));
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
        chat={<div className={chat.chatContent} role="region" aria-label={discordText("rBIGBL", "Create Thread")}>
            <ScrollerAuto className="ic-forum-scroller ic-scroller">
                <div className="ic-thread-form" inert={!!sending}>
                    <TextInput label={discordText("j3XWjD", "Thread Name")} placeholder={label} value={name} maxLength={100} error={error} dir="auto"
                        inputRef={(node: HTMLInputElement | null) => { field.current = node; }} onChange={(next: string) => {
                            change({ name: next });
                            setError(undefined);
                            update(another);
                        }} />
                    <div role="group" aria-label={discordText("F1zyvU", "Private Thread")}>
                        <span className="ic-poll-label" aria-hidden>{discordText("F1zyvU", "Private Thread")}</span>
                        <Checkbox checked={isPrivate} label={discordText("TRPp3g", "Only people you invite and moderators can see")} onChange={next => {
                            change({ isPrivate: next });
                            setProblem(undefined);
                            update(another);
                        }} />
                        {isPrivate && <p className="ic-thread-sub">{discordText("EWXycz", "You can invite new people by @mentioning them.")}</p>}
                    </div>
                </div>
            </ScrollerAuto>
            {problem && <div className="ic-status" role="alert">{problem}</div>}
            <Composer room={place} place={`"${name.trim() || label}"`} people={server.members} draft={draft} update={update} send={send} sent={() => {}} check={check} />
        </div>} />;
}
