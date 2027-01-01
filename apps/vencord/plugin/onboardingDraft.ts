// What an editor has changed in the questions and not saved yet.
import { type Answer, MAX_ANSWER_TEXT, MAX_ANSWER_TITLE, MAX_TITLE, MIN_CHANNELS, MIN_WRITABLE, type Onboarding, type Question, type Setup } from "./onboarding";
import { textProblem } from "./protocol";

// `key` stays the same while somebody writes. New ones have no ID yet.
export interface AnswerDraft extends Answer { key: string; }
export interface QuestionDraft extends Omit<Question, "answers"> { key: string; answers: AnswerDraft[]; }
export interface SetupDraft { enabled: boolean; defaults: string[]; questions: QuestionDraft[]; }

let last = 0;
const key = () => "new-" + ++last;
export const newAnswer = (): AnswerDraft => ({ key: key(), title: "", channels: [] });
export const newQuestion = (): QuestionDraft => ({ key: key(), title: "", menu: false, single: false, required: false, joining: true, answers: [newAnswer()] });

export const draftOf = ({ enabled, defaults, questions }: Setup): SetupDraft => ({
    enabled, defaults, questions: questions.map(question => ({ ...question, key: question.id!, answers: question.answers.map(answer => ({ ...answer, key: answer.id! })) }))
});

// Spaces at the ends and an empty description are never saved.
export const setupOf = ({ enabled, defaults, questions }: SetupDraft): Setup => ({
    enabled, defaults, questions: questions.map(({ key: _key, answers, ...question }) => ({
        ...question, title: question.title.trim(), answers: answers.map(({ key: _, description, ...answer }) => ({
            ...answer, title: answer.title.trim(), ...description?.trim() && { description: description.trim() }
        }))
    }))
});

// What counts as the same. The community has its own order of channels, and it
// gives new questions their IDs.
const plain = (setup: Setup) => ({
    enabled: setup.enabled, defaults: setup.defaults.toSorted(), questions: setup.questions.map(({ title, menu, single, required, joining, answers }) => [
        title, menu, single, required, joining, answers.map(answer =>
            [answer.title, answer.description, answer.emoji && (answer.emoji.id ?? answer.emoji.name), answer.channels.toSorted()])
    ])
});
type Field = keyof SetupDraft;
const fields: Field[] = ["enabled", "defaults", "questions"];
const differ = (field: Field, one: SetupDraft, other: SetupDraft) =>
    JSON.stringify(plain(setupOf(one))[field]) !== JSON.stringify(plain(setupOf(other))[field]);
export const changed = (one: SetupDraft, other: SetupDraft) => fields.some(field => differ(field, one, other));
// Whether the community has what was sent.
export const stored = (sent: Setup, now: Setup) => JSON.stringify(plain(sent)) === JSON.stringify(plain(now));

const names: Record<Field, string> = { enabled: "whether onboarding is on", defaults: "the default channels", questions: "the questions" };
// Channels one by one: what this editor added and removed, on what the community
// has now. A channel that is hidden for a while must not get lost in a save.
const mergeChannels = (mine: string[], before: string[], after: string[]) =>
    [...after.filter(number => mine.includes(number) || !before.includes(number)), ...mine.filter(number => !before.includes(number) && !after.includes(number))];
function mergeQuestions(mine: QuestionDraft[], before: QuestionDraft[], after: QuestionDraft[]) {
    const channels = (questions: QuestionDraft[], question: string, answer: string) => questions.find(({ key }) => key === question)?.answers.find(({ key }) => key === answer)?.channels;
    return mine.map(question => ({ ...question, answers: question.answers.map(answer => {
        const [was, now] = [before, after].map(all => channels(all, question.key, answer.key));
        return was && now ? { ...answer, channels: mergeChannels(answer.channels, was, now) } : answer;
    }) }));
}

// Everything that this editor left alone comes from the community.
export function mergeDraft(draft: SetupDraft, before: SetupDraft, after: SetupDraft) {
    const mine = (field: Field) => differ(field, draft, before);
    const merged: SetupDraft = {
        enabled: (mine("enabled") ? draft : after).enabled, defaults: mergeChannels(draft.defaults, before.defaults, after.defaults),
        questions: mine("questions") ? mergeQuestions(draft.questions, before.questions, after.questions) : after.questions
    };
    const theirs = fields.filter(field => differ(field, before, after));
    return {
        draft: merged, left: changed(merged, after),
        text: theirs.length ? `Someone else changed ${new Intl.ListFormat("en").format(theirs.map(field => names[field]))} first.` : "Someone else saved this first.",
        // Of the questions only one version can stay.
        both: theirs.includes("questions") && mine("questions") && differ("questions", merged, after)
    };
}

interface Seen { number?: string; type: string; }
// What is missing to switch it on, as far as a client can tell. Only the
// community knows which channels everyone can see and write in.
export function requirements(defaults: string[], channels: Seen[]) {
    const chosen = channels.filter(({ number }) => number !== undefined && defaults.includes(number));
    const writable = chosen.filter(({ type }) => type === "text" || type === "forum").length;
    const missing = Math.max(0, MIN_CHANNELS - chosen.length), missingWritable = Math.max(0, MIN_WRITABLE - writable);
    return { chosen: chosen.length, writable, missing, missingWritable, met: !missing && !missingWritable };
}

export function textError(value: string, max: number, required: boolean): string | undefined {
    const text = value.trim();
    if (!text) return required ? "Enter a text." : undefined;
    const problem = textProblem(text, max);
    return problem && (problem === "long" ? `Use at most ${max} characters. An emoji counts as two or more.` : problem === "empty" ? "Use at least one visible character."
        : "Remove invisible characters and characters that change the text direction.");
}

export const answerProblem = ({ title, description = "", channels }: AnswerDraft) =>
    !!textError(title, MAX_ANSWER_TITLE, true) || !!textError(description, MAX_ANSWER_TEXT, false) || !channels.length;
export const questionProblem = ({ title, answers }: QuestionDraft) => !!textError(title, MAX_TITLE, true) || !answers.length || answers.some(answerProblem);

// What may not be saved, in words, or nothing.
export function saveProblem(draft: SetupDraft, channels: Seen[]) {
    const wrong = draft.questions.findIndex(questionProblem);
    if (wrong >= 0) return `Question ${wrong + 1} isn’t complete. It needs a title, and each answer needs a title and at least one channel.`;
    return draft.enabled && !requirements(draft.defaults, channels).met ? "Onboarding can’t be on with these default channels. Add more, or switch it off." : undefined;
}

export const moved = <T>(list: T[], at: number, step: number) => {
    const next = [...list];
    [next[at], next[at + step]] = [next[at + step], next[at]];
    return next;
};

// For the preview, in which what is new needs some ID.
export const previewOf = ({ defaults, questions }: SetupDraft): Pick<Onboarding, "defaults" | "questions"> => ({
    defaults, questions: questions.map(question => ({ ...question, id: question.key, title: question.title.trim() || "Question", answers: question.answers.map(answer => ({ ...answer, id: answer.key, title: answer.title.trim() || "Answer" })) }))
});
