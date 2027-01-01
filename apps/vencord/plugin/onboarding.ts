// Discord's onboarding, in the main process and in the view: questions whose
// answers add channels to a member's list. docs/onboarding.md has the host's
// rules. An answer never gives a role or any other right.
import { validEmoji } from "./membershipReactions";
import { validMember, validRevision } from "./membershipFeature";
import { showable } from "./protocol";
import { record, snowflake } from "./validation";

// As many as the host takes.
export const MAX_QUESTIONS = 3, MAX_ANSWERS = 10, MAX_CHANNELS = 200;
export const MAX_TITLE = 100, MAX_ANSWER_TITLE = 50, MAX_ANSWER_TEXT = 100;
// Discord's numbers for switching it on.
export const MIN_CHANNELS = 7, MIN_WRITABLE = 5;

// One of the community's emoji, or a Unicode emoji as the name.
export interface AnswerEmoji { id?: string; name: string; animated: boolean; }

// Without an ID it is new, and the host chooses one. Channels are the numbers
// that the directory has as `number`.
export interface Answer { id?: string; title: string; description?: string; emoji?: AnswerEmoji; channels: string[]; }

export interface Question {
    id?: string;
    title: string;
    // Discord shows this kind as a menu.
    menu: boolean;
    single: boolean;
    required: boolean;
    // Whether it is asked when somebody joins, and not only found later.
    joining: boolean;
    answers: Answer[];
}

export interface Setup { enabled: boolean; defaults: string[]; questions: Question[]; }

export interface Onboarding extends Setup {
    revision: number;
    // Only for whoever may change it: too few channels are left to be in use.
    below?: boolean;
}

// What a member wants to see in their list.
export interface Wishes { answers: string[]; added: string[]; removed: string[]; all: boolean; }

export interface OwnOnboarding extends Wishes {
    enabled: boolean;
    // Joined while there were questions, and has not answered yet.
    pending: boolean;
    // What the list shows. Null means every channel.
    channels: string[] | null;
    revision: number;
    // The revision of the questions that this belongs to.
    of: number;
}

export type OnboardingAction = { guildId: string; } & (
    | { action: "read"; }
    | { action: "answer"; wishes: Wishes; revision: number; of: number; }
    | { action: "save"; setup: Setup; revision: number; }
);

export type OnboardingResult =
    | { state: "read"; onboarding: Onboarding; own: OwnOnboarding; }
    | { state: "answered"; own: OwnOnboarding; }
    | { state: "saved"; onboarding: Onboarding; }
    | { state: "limited"; seconds: number; }
    // "conflict": it is not as it was read. "below": too few channels.
    // After "unclear" the change may have been made. Read again.
    | { state: "denied" | "gone" | "conflict" | "below" | "invalid" | "unauthorized" | "unclear"; };

function invalid(what: string): never {
    throw new Error("Invalid onboarding: " + what);
}
const flag = (value: unknown) => typeof value === "boolean" ? value : invalid("flag");
const revision = (value: unknown) => validRevision(value) ? value : invalid("revision");
const text = (value: unknown, max: number) => showable(value, max) ? value.trim() : invalid("text");
function list(value: unknown, max: number): unknown[] {
    return Array.isArray(value) && value.length <= max ? value : invalid("list");
}
function ids(value: unknown, max = MAX_CHANNELS) {
    const all = list(value, max).map(snowflake);
    return new Set(all).size === all.length ? all : invalid("duplicate");
}

function parseEmoji(value: unknown): AnswerEmoji {
    if (!record(value)) return invalid("emoji");
    const animated = flag(value.animated);
    if (value.id === null) return validEmoji(value.name) && !animated ? { name: value.name, animated } : invalid("emoji");
    if (typeof value.name !== "string" || !/^\w{2,32}$/.test(value.name)) return invalid("emoji");
    return { id: snowflake(value.id), name: value.name, animated };
}

function parseAnswer(value: unknown): Answer {
    if (!record(value)) return invalid("answer");
    // An answer that gives a role is more than this client tells its member.
    if (list(value.role_ids, 0).length) invalid("role");
    return {
        id: snowflake(value.id), title: text(value.title, MAX_ANSWER_TITLE), channels: ids(value.channel_ids),
        ...value.description !== null && { description: text(value.description, MAX_ANSWER_TEXT) },
        ...value.emoji !== undefined && { emoji: parseEmoji(value.emoji) }
    };
}

function parseQuestion(value: unknown): Question {
    if (!record(value) || value.type !== 0 && value.type !== 1) return invalid("question");
    const answers = list(value.options, MAX_ANSWERS).map(parseAnswer);
    if (!answers.length) invalid("question without answers");
    return {
        id: snowflake(value.id), title: text(value.title, MAX_TITLE), menu: value.type === 1, single: flag(value.single_select),
        required: flag(value.required), joining: flag(value.in_onboarding), answers
    };
}

// A newer host may add fields, which are ignored.
export function parseOnboarding(value: unknown, guildId: string): Onboarding {
    if (!record(value) || value.guild_id !== guildId || value.mode !== 0) return invalid("answer");
    const questions = list(value.prompts, MAX_QUESTIONS).map(parseQuestion);
    const names = questions.flatMap(({ id, answers }) => [id, ...answers.map(answer => answer.id)]);
    if (new Set(names).size !== names.length) invalid("duplicate");
    return {
        enabled: flag(value.enabled), defaults: ids(value.default_channel_ids), questions, revision: revision(value.intercord_revision),
        ...value.below_requirements !== undefined && { below: flag(value.below_requirements) }
    };
}

export function parseOwn(value: unknown, guildId: string, memberId: string): OwnOnboarding {
    if (!record(value) || value.guild_id !== guildId || value.intercord_id !== memberId || !validMember(memberId)) return invalid("answer");
    const enabled = flag(value.enabled), pending = flag(value.pending);
    const channels = value.channel_ids === null ? null : ids(value.channel_ids);
    if (!enabled && (pending || channels)) invalid("switched off");
    return {
        enabled, pending, channels, answers: ids(value.onboarding_responses, MAX_QUESTIONS * MAX_ANSWERS),
        added: ids(value.added_channel_ids), removed: ids(value.removed_channel_ids), all: flag(value.show_all_channels),
        revision: revision(value.revision), of: revision(value.onboarding_revision)
    };
}

// An unknown version hides the feature. The rest still works.
export function parseOnboardingCapability(metadata: unknown): { guildId: string; } | undefined {
    if (!record(metadata)) return;
    const { memberDiscordApi: api, memberOnboarding: offer } = metadata;
    if (!record(api) || api.version !== 1 || !record(offer) || offer.version !== 1 || Object.keys(offer).length !== 1) return;
    try {
        return { guildId: snowflake(api.guildId) };
    } catch {
        return;
    }
}
