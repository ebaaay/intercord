// The questions of an open community and what this member answered. Read once,
// and again after each notice, each own change and each answer that says it is old.
import type { Onboarding, OnboardingAction, OnboardingResult, OwnOnboarding, Question, Setup, Wishes } from "./onboarding";

const RETRY_MS = [5_000, 30_000, 120_000];
// How long a community waits for its channel list. Then it opens with every channel.
export const SETTLE_MS = 2_000;

export interface OnboardingView {
    // Whether the host has answered, or has been waited for.
    settled: boolean;
    onboarding?: Onboarding;
    own?: OwnOnboarding;
}

type Visit = { onboarding: (action: OnboardingAction) => Promise<OnboardingResult>; };
type Numbered = { id: string; number?: string; };

// What the member has now. Whoever was here before the questions sees everything.
export const wishesNow = ({ answers, added, removed, all, channels }: OwnOnboarding): Wishes => ({ answers, added, removed, all: all || !channels });
export const joiningQuestions = ({ onboarding }: OnboardingView) => onboarding?.questions.filter(({ joining }) => joining) ?? [];
// Whether somebody who joined still has questions to answer.
export const waiting = (view?: OnboardingView) => !!view?.own?.pending && joiningQuestions(view).length > 0;

const chosenIn = ({ answers }: Question, chosen: readonly string[]) => answers.some(({ id }) => id !== undefined && chosen.includes(id));
// The questions that the host wants answered before it takes anything.
export const unanswered = (questions: Question[], chosen: readonly string[]) =>
    questions.filter(question => question.required && question.joining && !chosenIn(question, chosen));

// As the host makes the list: what everybody starts with, the channels of the
// answers and the added ones, without the removed ones.
export function listOf({ defaults, questions }: Pick<Setup, "defaults" | "questions">, { answers, added, removed, all }: Wishes) {
    if (all) return null;
    const opened = questions.flatMap(question => question.answers).filter(({ id }) => id !== undefined && answers.includes(id)).flatMap(({ channels }) => channels);
    const list = new Set([...defaults, ...opened, ...added]);
    for (const number of removed) list.delete(number);
    return list;
}

// The channels that the list shows, or nothing if it shows all of them.
export function listedChannels(channels: Numbered[], view?: OnboardingView): Set<string> | undefined {
    const shown = view?.own?.channels;
    if (!shown) return;
    const numbers = new Set(shown);
    return new Set(channels.filter(({ number }) => number !== undefined && numbers.has(number)).map(({ id }) => id));
}

// Shows or hides some channels. `numbers` are all that the member sees.
export function follow(setup: Setup, wishes: Wishes, channels: string[], on: boolean, numbers: string[]): Wishes {
    const changed = new Set(channels);
    // While everything is shown, only these go.
    const before = listOf(setup, wishes) ?? new Set(numbers), base = listOf(setup, { ...wishes, added: [], removed: [], all: false })!;
    const shown = (number: string) => changed.has(number) ? on : before.has(number);
    return {
        answers: wishes.answers, all: false,
        added: numbers.filter(number => shown(number) && !base.has(number)), removed: numbers.filter(number => !shown(number) && base.has(number))
    };
}

// Chooses or takes back one answer. A single choice replaces the other one.
export function choose(question: Question, chosen: readonly string[], id: string): string[] {
    if (!question.single) return chosen.includes(id) ? chosen.filter(one => one !== id) : [...chosen, id];
    return [...chosen.filter(one => !question.answers.some(answer => answer.id === one)), id];
}

// The same wishes with other answers. What a new answer brings is shown, also if
// the member had hidden it before.
export function withAnswers(questions: Question[], wishes: Wishes, answers: string[]): Wishes {
    const fresh = questions.flatMap(question => question.answers).filter(({ id }) => id !== undefined && answers.includes(id) && !wishes.answers.includes(id));
    const opened = new Set(fresh.flatMap(({ channels }) => channels));
    return { ...wishes, answers, removed: wishes.removed.filter(number => !opened.has(number)) };
}

// Answers that somebody has not sent yet, for as long as Discord's page lives.
// `left` is the visit in which they closed the questions.
interface Started { place: { accountId: string; address: string; }; chosen: string[]; step: number; left?: string; }
const started = new Map<string, Started>();
const keyOf = ({ accountId, address }: Started["place"]) => JSON.stringify([accountId, address]);
export const startedAnswers = (place: Started["place"]) => started.get(keyOf(place));
export function keepStarted(place: Started["place"], now?: Omit<Started, "place">) {
    if (now) started.set(keyOf(place), { ...now, place });
    else started.delete(keyOf(place));
}
export function dropStarted(match: (place: Started["place"]) => boolean) {
    for (const [key, { place }] of started) if (match(place)) started.delete(key);
}

export function createOnboardingState({ onboarding }: Visit, guildId: string) {
    const listeners = new Set<(view: OnboardingView) => void>();
    let view: OnboardingView = { settled: false };
    let running: Promise<boolean> | undefined, again = false, stopped = false, tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One change after the other, because each needs the revision that the last one made.
    let queue: Promise<unknown> = Promise.resolve(), changes = 0;
    const ask = (action: OnboardingAction): Promise<OnboardingResult> => onboarding(action).catch(() => ({ state: "unclear" }));
    const settling = setTimeout(() => show({}), SETTLE_MS);

    function show(next: Partial<OnboardingView>) {
        const after = { ...view, ...next, settled: true };
        // The same view for the same answer, so that nothing is drawn again.
        if (stopped || JSON.stringify(after) === JSON.stringify(view)) return;
        view = after;
        for (const changed of listeners) changed(view);
    }

    async function read(): Promise<boolean> {
        clearTimeout(timer);
        const during = changes, result = await ask({ action: "read", guildId });
        if (stopped || result.state === "unauthorized") return false;
        if (again || changes !== during) {
            // This answer may be older than the notice or the change that came meanwhile.
            again = false;
            return read();
        }
        if (result.state !== "read") {
            const delay = Math.max(RETRY_MS[tries++] ?? 0, result.state === "limited" ? result.seconds * 1000 : 0);
            if (tries <= RETRY_MS.length) timer = setTimeout(() => void refresh(), delay * (1 + Math.random()));
            // Whatever it is, the member gets into the community.
            show({});
            return false;
        }
        tries = 0;
        show({ onboarding: result.onboarding, own: result.own });
        return true;
    }
    // Whether the view is now as the host has it.
    function refresh() {
        if (stopped) return Promise.resolve(false);
        if (running) again = true;
        return running ??= read().finally(() => { running = undefined; });
    }
    function queued<T>(work: () => Promise<T>) {
        const next = queue.then(work);
        queue = next.catch(() => {});
        return next;
    }
    return {
        view: () => view,
        refresh,
        subscribe(changed: (view: OnboardingView) => void) {
            listeners.add(changed);
            return () => { listeners.delete(changed); };
        },
        // `make` gets what the host has now, and runs again after a conflict.
        answer: (make: (setup: Onboarding, own: OwnOnboarding) => Wishes) => queued(async (): Promise<OnboardingResult> => {
            for (let attempt = 0; ; attempt++) {
                const { onboarding: setup, own } = view;
                if (stopped) return { state: "unauthorized" };
                if (!setup || !own?.enabled) return { state: "conflict" };
                changes++;
                // Of the questions that `make` got. Both were read at once, and a save can lie between them.
                const result = await ask({ action: "answer", guildId, wishes: make(setup, own), revision: own.revision, of: setup.revision });
                changes++;
                if (result.state === "answered") {
                    show({ own: result.own });
                    return result;
                }
                if (result.state === "unauthorized" || result.state === "limited") return result;
                const known = await refresh();
                if (result.state !== "conflict" || attempt || !known) return result;
            }
        }),
        save: (setup: Setup, revision: number) => queued(async (): Promise<OnboardingResult> => {
            if (stopped) return { state: "unauthorized" };
            const result = await ask({ action: "save", guildId, setup, revision });
            // Also the member's own list may be another one now.
            if (result.state !== "unauthorized" && result.state !== "limited") await refresh();
            return result;
        }),
        stop() {
            stopped = true;
            clearTimeout(timer);
            clearTimeout(settling);
            listeners.clear();
        }
    };
}
export type OnboardingState = ReturnType<typeof createOnboardingState>;
