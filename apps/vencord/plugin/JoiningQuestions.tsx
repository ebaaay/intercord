// The questions after joining, one after the other, and then the channels that
// they open. Nobody is stuck here: leaving always works, and everything else of
// the community is the same without an answer.
import { Button } from "@components/Button";
import { useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { FormEvent } from "react";

import { AnswerCards, needsAnswer } from "./AnswerCards";
import type { Channel } from "./chat";
import { discordText } from "./discordText";
import type { EmojiView } from "./emojiList";
import type { Question, Setup } from "./onboarding";
import { choose, listOf, unanswered } from "./onboardingState";
import { nameMark } from "./stageScreen";

interface Props {
    name: string;
    setup: Pick<Setup, "defaults" | "questions">;
    channels: Channel[];
    emoji?: EmojiView;
    // Where somebody left off.
    start?: { chosen: string[]; step: number; };
    keep?: (chosen: string[], step: number) => void;
    // Says what went wrong, if something did.
    finish: (chosen: string[]) => Promise<string | undefined>;
    leave: () => void;
    leaveLabel?: string;
}

export function JoiningQuestions({ name, setup, channels, emoji, start, keep, finish, leave, leaveLabel = discordText("nhJ8OC", "Skip for now") }: Props) {
    const questions: Question[] = setup.questions.filter(({ joining }) => joining);
    const [all, setChosen] = useState(start?.chosen ?? []);
    const [step, setStep] = useState(start?.step ?? 0);
    const [problem, setProblem] = useState<string>();
    const [busy, setBusy] = useState(false);
    const title = useRef<HTMLHeadingElement>(null);
    const closed = useRef(false);
    // The questions can change meanwhile. What is no longer offered does not count.
    const offered = new Set(questions.flatMap(({ answers }) => answers.map(({ id }) => id!)));
    const chosen = all.filter(id => offered.has(id));
    const missing = unanswered(questions, chosen)[0];
    const at = Math.min(step, missing ? questions.indexOf(missing) : questions.length);
    const question = questions.at(at) as Question | undefined;
    useEffect(() => {
        closed.current = false;
        return () => { closed.current = true; };
    }, []);
    useLayoutEffect(() => { title.current?.focus(); }, [at, question?.id]);

    function go(next: number) {
        setProblem(undefined);
        setStep(next);
        keep?.(chosen, next);
    }
    function pick(id: string) {
        const next = choose(question!, chosen, id);
        setProblem(undefined);
        setChosen(next);
        // A question that came back is not passed by its answer alone.
        setStep(at);
        keep?.(next, at);
    }
    async function submit(event: FormEvent) {
        event.preventDefault();
        if (busy) return;
        if (question) return missing?.id === question.id ? setProblem(needsAnswer()) : go(at + 1);
        setBusy(true);
        setProblem(undefined);
        const wrong = await finish(chosen);
        if (closed.current) return;
        setBusy(false);
        setProblem(wrong);
    }

    const answers = question?.answers.some(({ id }) => chosen.includes(id!));
    const list = listOf(setup, { answers: chosen, added: [], removed: [], all: false })!;
    const shown = channels.filter(({ number }) => number !== undefined && list.has(number));
    return <div className="ic-joining">
        <form onSubmit={submit} aria-busy={busy} aria-labelledby="ic-joining-title">
            <p className="ic-joining-place"><bdi>{name}</bdi>{question && ` · Question ${at + 1} of ${questions.length}`}</p>
            <progress max={questions.length + 1} value={at + 1} aria-hidden />
            <h2 id="ic-joining-title" ref={title} tabIndex={-1}><bdi>{question ? question.title : discordText("jHytat", "You're all set!")}</bdi></h2>
            {question ? <AnswerCards key={question.id} question={question} chosen={chosen} view={emoji} labelledBy="ic-joining-title" choose={pick} /> : <>
                <p>These channels will be in your channel list. You can change them later under {discordText("h9mGOP", "Channels & Roles")}.</p>
                <ul className="ic-joining-channels" aria-label="Your channels">{shown.map(channel => <li key={channel.id}><bdi>{nameMark(channel.type)}{channel.name}</bdi></li>)}</ul>
            </>}
            <div role="alert" className="ic-settings-problem">{problem}</div>
            <div className="ic-joining-buttons">
                <Button type="button" variant="secondary" disabled={busy} onClick={leave}>{leaveLabel}</Button>
                <span />
                {at > 0 && <Button type="button" variant="secondary" disabled={busy} onClick={() => go(at - 1)}>{discordText("13/7kX", "Back")}</Button>}
                <Button type="submit" disabled={busy}>{!question ? discordText("XcPHfw", "Finish") : answers || question.required ? discordText("PDTjLN", "Next") : discordText("B944yq", "Skip")}</Button>
            </div>
        </form>
    </div>;
}
