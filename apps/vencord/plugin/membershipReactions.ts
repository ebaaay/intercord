// Reactions to a channel's messages. The host decides; docs/server-design.md has
// the rules. Nothing here is an emoji of the community: only Unicode.
import { record } from "./validation";

export interface Reaction { emoji: string; count: number; me: boolean; }

const MAX_EMOJI = 20;

// The same form as the gateway's check, except that it also counts characters.
// Which emoji exist is for the host to say, so that new ones work here too.
export function validEmoji(value: unknown): value is string {
    return typeof value === "string" && new TextEncoder().encode(value).length <= 64 && /[^\x20-\x7e]/.test(value) &&
        !/[^0-9#*\u{80}-\u{10ffff}]|[\p{Cc}\p{Z}\p{Cs}\p{Bidi_Control}]/u.test(value);
}

// Writers may leave out the mark that asks for a picture. The host adds it.
const bare = (emoji: string) => emoji.replaceAll("\ufe0f", "");
export const sameEmoji = (one: string, other: string) => bare(one) === bare(other);

export function parseReactions(value: unknown): Reaction[] {
    if (!Array.isArray(value) || value.length > MAX_EMOJI) throw new Error("Invalid reactions");
    const reactions = value.map(item => {
        if (!record(item) || Object.keys(item).length !== 3 || !validEmoji(item.emoji) || typeof item.me !== "boolean" ||
            typeof item.count !== "number" || !Number.isSafeInteger(item.count) || item.count < 1) throw new Error("Invalid reactions");
        return { emoji: item.emoji, count: item.count, me: item.me };
    });
    if (new Set(reactions.map(({ emoji }) => emoji)).size !== reactions.length) throw new Error("Invalid reactions");
    return reactions;
}

export function reactionPath(messages: string, id: string, emoji: unknown) {
    if (!validEmoji(emoji)) throw new Error("Invalid emoji");
    return `${messages}/${id}/reactions/${encodeURIComponent(emoji)}/@me`;
}

export function reactionTarget(rest: string) {
    const match = /^\/msg-[1-9][0-9]{0,18}\/reactions\/([^/?#]{1,192})\/@me$/.exec(rest);
    try {
        const emoji = match && decodeURIComponent(match[1]);
        // One spelling only, the one that reactionPath makes.
        return !!match && validEmoji(emoji) && encodeURIComponent(emoji) === match[1];
    } catch {
        return false;
    }
}

// Whether an emoji that nobody used here yet still has a place.
export const hasRoom = (reactions: Reaction[] = []) => reactions.length < MAX_EMOJI;

function withOwn(reactions: Reaction[] = [], emoji: string, me: boolean): Reaction[] {
    const found = reactions.find(entry => sameEmoji(entry.emoji, emoji));
    if (!found) return me ? [...reactions, { emoji, count: 1, me }] : reactions;
    if (found.me === me) return reactions;
    const count = found.count + (me ? 1 : -1);
    return reactions.flatMap(entry => entry !== found ? entry : count ? { ...entry, count, me } : []);
}

export function withReactions<M extends { reactions?: Reaction[]; }>({ reactions: _old, ...message }: M, reactions: Reaction[]): M {
    return { ...message, ...reactions.length && { reactions } } as M;
}

export interface Wish { message: string; emoji: string; reacted: boolean; done?: boolean; }

// What the member clicked and the host has not confirmed. It is laid over the
// host's answer and never added to it, so that nothing can count twice.
export function createWishes(redraw: (wishes: Wish[]) => void) {
    let wishes: Wish[] = [];
    function set(next: Wish[]) {
        if (next.length === wishes.length && next.every((wish, i) => wish === wishes[i])) return;
        redraw(wishes = next);
    }
    return {
        // Nothing if a request for this emoji is on its way. That one goes on to the new wish.
        make(message: string, emoji: string, reacted: boolean) {
            const same = (wish: Wish) => wish.message === message && sameEmoji(wish.emoji, emoji);
            const running = wishes.find(wish => same(wish) && !wish.done);
            if (running) {
                running.reacted = reacted;
                redraw(wishes = [...wishes]);
                return;
            }
            const wish: Wish = { message, emoji, reacted };
            set([...wishes.filter(other => !same(other)), wish]);
            return wish;
        },
        drop: (wish: Wish) => set(wishes.filter(other => other !== wish)),
        // A page that was asked for after these answers has them.
        dropDone: () => set(wishes.filter(wish => !wish.done))
    };
}

// Ask until the host's answer is for the last click.
export async function grant(wish: Wish, ask: (reacted: boolean) => Promise<Reaction[]>) {
    for (;;) {
        const { reacted } = wish;
        const reactions = await ask(reacted);
        if (wish.reacted !== reacted) continue;
        wish.done = true;
        return reactions;
    }
}

export function applyWishes<M extends { id: string; reactions?: Reaction[]; }>(messages: M[] | undefined, wishes: Wish[]) {
    if (!messages || !wishes.length) return messages;
    return messages.map(message => {
        const reactions = wishes.reduce((list, wish) => wish.message === message.id ? withOwn(list, wish.emoji, wish.reacted) : list, message.reactions);
        return reactions === message.reactions ? message : withReactions(message, reactions ?? []);
    });
}
