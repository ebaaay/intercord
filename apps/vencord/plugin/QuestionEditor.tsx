// One question of onboarding with its answers, in the server settings.
import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { useEffect, useRef, useState } from "@webpack/common";

import { AnswerPicture, required } from "./AnswerCards";
import { ChannelPicker } from "./ChannelPicker";
import { TextField } from "./CommunityOverview";
import { discordText } from "./discordText";
import type { EmojiView } from "./emojiList";
import { MAX_ANSWER_TEXT, MAX_ANSWER_TITLE, MAX_ANSWERS, MAX_TITLE } from "./onboarding";
import { type AnswerDraft, moved, newAnswer, type QuestionDraft, textError } from "./onboardingDraft";
import { ReactionPicker } from "./Reactions";
import type { Directory } from "./room";

interface Shared { server: Directory; emoji?: EmojiView; disabled: boolean; note: (text: string) => void; }

function EmojiField({ answer, emoji: view, disabled, name, change }: Omit<Shared, "server" | "note"> & { answer: AnswerDraft; name: string; change: (emoji?: AnswerDraft["emoji"]) => void; }) {
    const [picking, setPicking] = useState(false);
    const button = useRef<HTMLButtonElement>(null);
    const { emoji } = answer;
    return <div className="ic-channel-buttons ic-answer-emoji-field">
        {emoji && <AnswerPicture emoji={emoji} view={view} />}
        <Button type="button" size="small" variant="secondary" disabled={disabled} ref={button} aria-haspopup="dialog" aria-label={`Choose the emoji of ${name}`} onClick={() => setPicking(true)}>{discordText("iMJO37", "Add Emoji")}</Button>
        {!!view?.list?.length && <select aria-label={`The server’s emoji for ${name}`} value={emoji?.id ?? ""} disabled={disabled} onChange={event => {
            const own = view.byId.get(event.currentTarget.value);
            change(own && { id: own.id, name: own.name, animated: own.animated });
        }}>
            <option value="">The server’s emoji</option>
            {view.list.map(({ id, name }) => <option key={id} value={id}>:{name}:</option>)}
        </select>}
        {emoji && <Button type="button" size="small" variant="secondary" disabled={disabled} aria-label={`Remove the emoji of ${name}`} onClick={() => {
            change();
            button.current?.focus();
        }}>{discordText("N86XcP", "Remove")}</Button>}
        {picking && !disabled && <ReactionPicker inDialog name={discordText("iMJO37", "Add Emoji")} choose={name => change({ name, animated: false })} close={() => {
            setPicking(false);
            button.current?.focus();
        }} />}
    </div>;
}

export function QuestionEditor({ question, change, close, ...shared }: Shared & { question: QuestionDraft; change: (question: QuestionDraft) => void; close: () => void; }) {
    const { disabled, note, server } = shared, { answers, title } = question;
    const heading = useRef<HTMLHeadingElement>(null);
    const add = useRef<HTMLButtonElement>(null);
    useEffect(() => { heading.current?.focus(); }, []);
    const edit = (more: Partial<QuestionDraft>) => change({ ...question, ...more });
    const editAnswer = (key: string, more: Partial<AnswerDraft>) => edit({ answers: answers.map(answer => answer.key === key ? { ...answer, ...more } : answer) });
    return <>
        <h2 ref={heading} tabIndex={-1}>{discordText("WBiKnI", "Question")}</h2>
        <Button type="button" variant="secondary" onClick={close}>{discordText("qZpU3S", "Back to Onboarding Settings")}</Button>
        <TextField id="ic-question-title" label={discordText("WBiKnI", "Question")} value={title} max={MAX_TITLE} problem={textError(title, MAX_TITLE, true)} readOnly={disabled} onChange={title => edit({ title })} />
        <FormSwitch title={discordText("uCebZa", "Allow multiple answers")} value={!question.single} disabled={disabled} onChange={on => edit({ single: !on })} hideBorder />
        <FormSwitch title="Ask when somebody joins" description="Otherwise members find it only under Channels & Roles." value={question.joining} disabled={disabled} onChange={joining => edit({ joining })} hideBorder />
        <FormSwitch title={required()} description="New members can’t finish without an answer." value={question.required} disabled={disabled} onChange={required => edit({ required })} hideBorder />
        <h3>{discordText("oMBfeS", "Answers")} ({answers.length} of {MAX_ANSWERS})</h3>
        {answers.map((answer, at) => {
            const name = `answer ${at + 1}`, id = "ic-answer-" + answer.key;
            return <section key={answer.key} className="ic-answer-editor" role="group" aria-label={`Answer ${at + 1}`}>
                <div className="ic-channel-buttons"><strong>Answer {at + 1}</strong><span />
                    {[-1, 1].map(step => <Button key={step} type="button" size="small" variant="secondary" aria-label={`Move ${name} ${step < 0 ? "up" : "down"}`} disabled={disabled || !answers[at + step]} onClick={() => {
                        edit({ answers: moved(answers, at, step) });
                        note(`Moved to place ${at + step + 1}.`);
                    }}>{step < 0 ? "↑" : "↓"}</Button>)}
                    <Button type="button" size="small" variant="secondary" aria-label={`Remove ${name}`} disabled={disabled} onClick={() => {
                        edit({ answers: answers.filter(({ key }) => key !== answer.key) });
                        note(`Removed ${name}.`);
                        add.current?.focus();
                    }}>{discordText("N86XcP", "Remove")}</Button>
                </div>
                <TextField id={id} label={`Title of ${name}`} value={answer.title} max={MAX_ANSWER_TITLE} problem={textError(answer.title, MAX_ANSWER_TITLE, true)} readOnly={disabled} onChange={title => editAnswer(answer.key, { title })} />
                <TextField id={id + "-text"} label={`Description of ${name}`} value={answer.description ?? ""} max={MAX_ANSWER_TEXT} problem={textError(answer.description ?? "", MAX_ANSWER_TEXT, false)} readOnly={disabled} onChange={description => editAnswer(answer.key, { description })} />
                <EmojiField answer={answer} emoji={shared.emoji} disabled={disabled} name={name} change={emoji => editAnswer(answer.key, { emoji })} />
                <ChannelPicker label={`Channels of ${name}`} server={server} value={answer.channels} disabled={disabled} note={note} onChange={channels => editAnswer(answer.key, { channels })} />
                {!answer.channels.length && <span className="ic-settings-problem">Choose at least one channel that this answer shows.</span>}
            </section>;
        })}
        <div><Button type="button" ref={add} disabled={disabled || answers.length >= MAX_ANSWERS} onClick={() => edit({ answers: [...answers, newAnswer()] })}>Add answer</Button></div>
    </>;
}
