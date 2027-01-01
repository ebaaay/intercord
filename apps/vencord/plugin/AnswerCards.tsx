// One question of onboarding with its answers as cards, as Discord shows them.
// The cards are real radio buttons and checkboxes, so every key works.
import { findExportedComponentLazy } from "@webpack";
import { React } from "@webpack/common";

import { CustomEmoji } from "./CustomEmoji";
import { discordText } from "./discordText";
import type { EmojiView } from "./emojiList";
import type { AnswerEmoji, Question } from "./onboarding";
import { Emoji } from "./Reactions";

const Check = findExportedComponentLazy("CheckmarkLargeIcon");

export const required = () => discordText("EkokLy", "Required");
export const needsAnswer = () => discordText("dA1dSf", "This is a required question.");

export function AnswerPicture({ emoji, view }: { emoji: AnswerEmoji; view?: EmojiView; }) {
    if (emoji.id === undefined) return <Emoji emojiName={emoji.name} size="reaction" animated={false} className="ic-answer-emoji" />;
    return view ? <CustomEmoji id={emoji.id} name={emoji.name} view={view} className="ic-answer-emoji" /> : null;
}

export function AnswerCards({ question, chosen, view, disabled, labelledBy, choose }: {
    question: Question; chosen: readonly string[]; view?: EmojiView; disabled?: boolean;
    // The heading with the question's title.
    labelledBy: string; choose: (id: string) => void;
}) {
    const id = React.useId();
    return <div role={question.single ? "radiogroup" : "group"} aria-labelledby={labelledBy} aria-describedby={id} aria-required={question.single ? question.required : undefined}>
        <p id={id} className="ic-answers-hint">
            {question.single ? discordText("0T8GGr", "Select one") : "Select all that apply"}
            {question.required && <> · <strong>{required()}</strong></>}
        </p>
        <div className="ic-answers">
            {question.answers.map(answer => <label key={answer.id} className="ic-answer" data-disabled={disabled || undefined}>
                <input type={question.single ? "radio" : "checkbox"} name={id} checked={chosen.includes(answer.id!)} disabled={disabled} onChange={() => choose(answer.id!)} />
                {answer.emoji && <span className="ic-answer-picture" aria-hidden><AnswerPicture emoji={answer.emoji} view={view} /></span>}
                <span className="ic-answer-text"><bdi>{answer.title}</bdi>{answer.description && <bdi className="ic-answer-more">{answer.description}</bdi>}</span>
                <span className="ic-answer-mark" aria-hidden><Check size="xs" color="currentColor" /></span>
            </label>)}
        </div>
    </div>;
}
