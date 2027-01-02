// "Channels & Roles": what a member answered, and which channels their list
// shows. As in Discord, each change counts at once. It changes no right.
import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { findExportedComponentLazy } from "@webpack";
import { useEffect, useRef, useState } from "@webpack/common";
import type { KeyboardEvent } from "react";

import { AnswerCards } from "./AnswerCards";
import type { Channel } from "./chat";
import { chat, Header } from "./discordParts";
import { discordText } from "./discordText";
import type { EmojiView } from "./emojiList";
import { iconOf, sections } from "./GuildChannels";
import type { OnboardingResult, Question, Setup, Wishes } from "./onboarding";
import { choose, follow, listOf, type OnboardingState, type OnboardingView, unanswered, waiting, wishesNow, withAnswers } from "./onboardingState";
import type { Directory } from "./room";
import { StatusBox, useSettingsStatus } from "./SettingsParts";
import { hasCalls } from "./stageScreen";

const BrowseIcon = findExportedComponentLazy("ChannelListMagnifyingGlassIcon");

export const channelsAndRoles = () => discordText("h9mGOP", "Channels & Roles");
export const browseChannels = () => discordText("et6wav", "Browse Channels");
export const browseTitle = (view?: OnboardingView) => view?.onboarding?.questions.length ? channelsAndRoles() : browseChannels();

export function answerText(result: OnboardingResult) {
    switch (result.state) {
        case "limited": return `You are changing this too often. Try again in ${result.seconds} ${result.seconds === 1 ? "second" : "seconds"}.`;
        case "conflict": return "The questions or your channels were changed somewhere else. Look at them again and repeat your change.";
        case "invalid": return "The community couldn’t save this. A question or a channel may have changed. Look at them again and repeat your change.";
        case "unauthorized": return "Your session has ended, so this wasn’t saved.";
        case "denied":
        case "gone": return "The community no longer takes answers. Nothing was changed.";
        default: return "Couldn’t confirm the change. You see what the community has now.";
    }
}

interface Props {
    server: Directory;
    view: OnboardingView;
    state: OnboardingState;
    emoji?: EmojiView;
    open: (channel: Channel) => void;
    // For somebody who left the questions after joining.
    resume: () => void;
}

// Made again after a conflict, on what the community has then.
type Change = (wishes: Wishes, setup: Setup) => Wishes;

// What was clicked is shown at once. Several changes can be on their way.
function useWishes({ view, state }: Pick<Props, "view" | "state">) {
    const [now, setNow] = useState<Wishes>();
    const { status, tell, note } = useSettingsStatus();
    const latest = useRef<Wishes | undefined>(undefined);
    const closed = useRef(false);
    useEffect(() => {
        closed.current = false;
        return () => { closed.current = true; };
    }, []);
    const wishes = now ?? wishesNow(view.own!);
    async function change(make: Change) {
        const next = make(latest.current ?? wishes, view.onboarding!);
        latest.current = next;
        setNow(next);
        note();
        const result = await state.answer((setup, own) => make(wishesNow(own), setup));
        if (closed.current) return;
        if (result.state !== "answered") tell(answerText(result), true);
        if (latest.current !== next) return;
        latest.current = undefined;
        setNow(undefined);
    }
    return { wishes, change, status, tell };
}

function Customize({ questions, wishes, emoji, change, tell }: {
    questions: Question[]; wishes: Wishes; emoji?: EmojiView;
    change: (make: Change) => void; tell: (text: string, urgent?: boolean) => void;
}) {
    // Only while a required question has no answer, because the community takes nothing before.
    const [draft, setDraft] = useState<string[]>();
    const chosen = draft ?? wishes.answers;
    function pick(question: Question, id: string) {
        const next = choose(question, chosen, id), missing = unanswered(questions, next);
        if (!missing.length) {
            setDraft(undefined);
            // Only this answer, so that one from another window stays.
            const on = next.includes(id), alone = (answers: string[]) => answers.includes(id) === on ? answers : choose(question, answers, id);
            return change((before, setup) => withAnswers(setup.questions, before, draft ? next : alone(before.answers)));
        }
        if (missing.some(one => one.id === question.id)) return tell(discordText("64tF+W", "At least one answer is required"), true);
        setDraft(next);
        tell("Your answers are saved once every required question has one.");
    }
    return <>{questions.map(question => <section key={question.id} className="ic-question">
        <h2 id={"ic-question-" + question.id}><bdi>{question.title}</bdi></h2>
        <AnswerCards question={question} chosen={chosen} view={emoji} labelledBy={"ic-question-" + question.id} choose={id => pick(question, id)} />
    </section>)}</>;
}

function Browse({ server, view, wishes, locked, change, open }: Pick<Props, "server" | "view" | "open"> & {
    wishes: Wishes; locked: boolean; change: (make: Change) => void;
}) {
    const setup = view.onboarding!, list = listOf(setup, wishes);
    const numbers = server.channels.flatMap(({ number }) => number ?? []);
    const shown = (number?: string) => !list || number !== undefined && list.has(number);
    // Where a click joins the call, and the microphone may open, the button says that.
    const action = ({ type, canConnect }: Channel) => hasCalls(type) && server.voiceChat && canConnect && (type === "voice" || server.stageChannels) ? type === "stage" ? "Join Stage" : "Join Voice" : discordText("W/A4Qp", "View Channel");
    const set = (channels: Channel[], on: boolean) => change((before, setup) => follow(setup, before, channels.flatMap(({ number }) => number ?? []), on, numbers));
    return <>
        <FormSwitch title={discordText("FB2ZZV", "Show All Channels")} description="Also those that are added later." value={!list} disabled={locked}
            onChange={all => change(before => ({ ...before, all }))} />
        {sections(server.channels, server.categories).filter(({ items }) => items.length).map(({ key, name, items }) => <section key={key} className="ic-browse-category" aria-label={name}>
            <h2><bdi>{name}</bdi></h2>
            <FormSwitch title={discordText("mSQwnW", "Follow Category")} description="Shows every channel that is in it now." value={items.every(({ number }) => shown(number))} disabled={locked} onChange={on => set(items, on)} hideBorder />
            <ul>{items.map(channel => ({ channel, Icon: iconOf(channel) })).map(({ channel, Icon }) => <li key={channel.id} className="ic-browse-channel">
                <Icon size="sm" color="currentColor" aria-hidden />
                <FormSwitch title={<bdi>{channel.name}</bdi>} description={channel.topic || undefined} value={shown(channel.number)} disabled={locked} onChange={on => set([channel], on)} hideBorder />
                <Button type="button" size="small" variant="secondary" aria-label={`${action(channel)}: ${channel.name}`} onClick={() => open(channel)}>{action(channel)}</Button>
            </li>)}</ul>
        </section>)}
    </>;
}

export function ChannelsAndRoles({ server, view, state, emoji, open, resume }: Props) {
    const { wishes, change, status, tell } = useWishes({ view, state });
    const questions = view.onboarding!.questions;
    const waits = waiting(view);
    // Whoever left the questions looks for a channel here, and the questions have their own button.
    const [tab, setTab] = useState<"customize" | "browse" | undefined>(waits ? "browse" : undefined);
    const shown = questions.length ? tab ?? "customize" : "browse";
    const tabs = [["customize", discordText("wTaN+K", "Customize")], ["browse", browseChannels()]] as const;
    // The community takes no channels from somebody whose required answers are missing.
    // From whoever just joined, a changed channel would count as their answers.
    const locked = waits || unanswered(questions, wishes.answers).length > 0 && !view.own!.revision;
    function move(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation();
        setTab(shown === "customize" ? "browse" : "customize");
        event.currentTarget.querySelector<HTMLElement>('[aria-selected="false"]')?.focus();
    }
    const title = browseTitle(view);
    return <main className="ic-browse" aria-label={title}>
        <Header className={chat.title} aria-label={title}>
            <Header.ChannelIcon icon={BrowseIcon} />
            <Header.Title wrapperClassName="ic-channel-title"><bdi className="ic-ellipsis">{title}</bdi></Header.Title>
        </Header>
        {questions.length > 0 && <div className="ic-browse-tabs" role="tablist" aria-label={title} onKeyDown={move}>
            {tabs.map(([id, label]) => <button key={id} type="button" role="tab" id={"ic-browse-tab-" + id} aria-controls="ic-browse-panel"
                aria-selected={shown === id} tabIndex={shown === id ? 0 : -1} onClick={() => setTab(id)}>{label}</button>)}
        </div>}
        <div className="ic-browse-scroll" id="ic-browse-panel" {...questions.length > 0 && { role: "tabpanel", "aria-labelledby": "ic-browse-tab-" + shown }}>
            <p>{discordText("+9etcM", "Customize what’s on your channel list, so you see just the stuff you care about.")}</p>
            <StatusBox {...status} />
            {waits ? <div className="ic-browse-note">
                <p>You haven’t finished the questions for new members yet, so you can’t change your channel list. You can open every channel under {browseChannels()}.</p>
                <Button type="button" onClick={resume}>{discordText("gZhF+3", "Continue")}</Button>
            </div> : shown === "browse" && locked && <div className="ic-browse-note">
                <p>Answer the required questions first. Then you can choose your channels here. Until then your list shows every channel.</p>
                <Button type="button" onClick={() => setTab("customize")}>{tabs[0][1]}</Button>
            </div>}
            {shown === "browse" ? <Browse {...{ server, view, wishes, locked, change, open }} />
                : !waits && <Customize {...{ questions, wishes, emoji, change, tell }} />}
        </div>
    </main>;
}
