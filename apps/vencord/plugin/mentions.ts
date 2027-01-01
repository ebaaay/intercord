// Whom a text mentions: `<@1>` is a member, `<@&1>` a role, and `@everyone` is
// itself. The host decides which of them take effect and says so with each
// message. A name is only ever text, taken from the member directory.
import type { Member, Role } from "./chat";
import { emojiLabels, type EmojiView } from "./emojiList";
import { type CustomEmoji, type SentSticker, stickerNames } from "./expressions";
import { validMember } from "./membershipFeature";
import { record } from "./validation";

export interface Mentions { everyone: boolean; members: string[]; roles: string[]; }

// A name that a writer picked, or that an edit began with, and what it stands for.
export interface Picked { label: string; token: string; }

export interface Names {
    self?: Member;
    members: Map<string, Member>;
    roles: Map<string, Role>;
    // Only for hosts with custom emoji.
    emoji?: EmojiView;
}

export type Suggestion = { kind: "member"; id: string; name: string; token: string; member: Member; } |
    { kind: "role"; id: string; name: string; token: string; role: Role; } |
    { kind: "everyone"; id: string; name: string; } |
    { kind: "emoji"; id: string; name: string; label: string; emoji: CustomEmoji; };

const UNKNOWN_MEMBER = "Unknown member", UNKNOWN_ROLE = "Unknown role";

export function parseMentions(value: unknown): Mentions {
    const ids = (list: unknown, valid: (id: unknown) => boolean): list is string[] => Array.isArray(list) &&
        list.length <= 2000 && list.every((id, i) => valid(id) && (i === 0 || list[i - 1] < id));
    if (!record(value) || Object.keys(value).length !== 3 || typeof value.everyone !== "boolean" || !ids(value.members, validMember) ||
        !ids(value.roles, id => typeof id === "string" && id !== "everyone" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ||
        !value.everyone && !value.members.length && !value.roles.length) throw new Error("Invalid mentions");
    return { everyone: value.everyone, members: value.members, roles: value.roles };
}

export function mentionNames({ members, roles = [] }: { members: Member[]; roles?: Role[]; }, self?: string, emoji?: EmojiView): Names {
    return {
        ...emoji && { emoji },
        self: members.find(member => member.id === self),
        members: new Map(members.flatMap(member => member.discordId ? [[member.discordId, member]] : [])),
        roles: new Map(roles.flatMap(role => role.discordId && role.id !== "everyone" ? [[role.discordId, role]] : []))
    };
}

export function mentionsReader(mentions: Mentions | undefined, { self }: Names) {
    return !!mentions && !!self && (mentions.everyone || mentions.members.includes(self.id) ||
        mentions.roles.some(id => !!self.roleIds?.includes(id)));
}

// The parts of a text in and out of `code`, by the same rule as the host's: as
// many backticks as began it end it, three or more end a block, and without an
// end they are only characters. So is one after a backslash.
function parts(text: string) {
    const found: { text: string; code: boolean; }[] = [];
    const ticks = (at: number) => /^`*/.exec(text.slice(at))![0].length;
    let start = 0, at = 0;
    while (at < text.length) {
        if (text[at] === "\\") at += 2;
        else if (text[at] !== "`") at++;
        else {
            const opening = ticks(at);
            let next = at + opening, end = 0;
            while (!end && (next = text.indexOf("`", next)) >= 0) {
                const closing = ticks(next);
                next += closing;
                if (closing === opening || Math.min(closing, opening) >= 3) end = next;
            }
            if (end) {
                found.push({ text: text.slice(start, at), code: false }, { text: text.slice(at, end), code: true });
                start = end;
            }
            at = end || at + opening;
        }
    }
    found.push({ text: text.slice(start), code: false });
    return found;
}

const outsideCode = (text: string, change: (text: string) => string) =>
    parts(text).map(part => part.code ? part.text : change(part.text)).join("");

export const mentionToken = /<@([!&]?)(\d+)>/;
const tokens = new RegExp(mentionToken, "g");
export const emojiToken = /<a?:(\w{2,32}):(\d+)>/;
const emojiTokens = new RegExp(emojiToken, "g");
const emojiStart = new RegExp("^" + emojiToken.source);

function known(names: Names, sign: string, id: string) {
    return sign === "&" ? names.roles.get(id)?.name : names.members.get(id)?.name;
}

export function mentionName(names: Names, sign: string, id: string) {
    return "@" + (known(names, sign, id) ?? (sign === "&" ? UNKNOWN_ROLE : UNKNOWN_MEMBER));
}

// For places that show plain text, such as a quote, a pin or a search result.
export function namedText(text: string, names: Names | undefined) {
    const emoji = names?.emoji, custom = emoji && emojiToken.test(text);
    if (!names || !custom && !mentionToken.test(text)) return text;
    return outsideCode(text, part => {
        const shown = part.replace(tokens, (_token, sign, id) => mentionName(names, sign, id));
        return emoji ? shown.replace(emojiTokens, (_token, name, id) => `:${emoji.byId.get(id)?.name ?? name}:`) : shown;
    });
}

// A poll's question is nobody's mention, and stickers alone are their names.
export const messageText = ({ content, poll, stickers }: { content: string; poll?: unknown; stickers?: SentSticker[]; }, names: Names | undefined) =>
    poll ? content : namedText(content, names) || (stickers ? stickerNames(stickers) : "");

// A letter or digit that goes on from a name makes it another word. Writing
// without spaces has no such end, and Korean puts endings right after a name.
const goesOn = /^(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])[\p{L}\p{N}]/u;

// As in Discord, a name that is typed between colons is an emoji too. What was
// picked before keeps its meaning, unless that emoji is gone.
export function withEmoji(text: string, before: Picked[] = [], view: EmojiView | undefined) {
    const gone = ({ token }: Picked) => !!view?.list && !view.byId.has(emojiStart.exec(token)?.[2] ?? "") && emojiStart.test(token);
    const picked = before.some(gone) ? before.filter(entry => !gone(entry)) : before;
    const typed = view && text.includes(":") ? emojiLabels(view.list).filter(({ label }) => text.includes(label) && !picked.some(entry => entry.label === label)) : [];
    return typed.length ? [...picked, ...typed.map(({ label, token }) => ({ label, token }))] : picked;
}

// Discord's rule for a bare link.
const bareLink = /https?:\/\/[^\s<]+[^<.,:;"'\]\s]/iy;

// What is sent for a text that shows names. An emoji's name in a link is part of the link.
export function mentionWire(text: string, picked: Picked[] = []) {
    if (!picked.length) return text;
    const longest = picked.toSorted((a, b) => b.label.length - a.label.length);
    return outsideCode(text, part => {
        let wire = "", link = 0;
        for (let at = 0; at < part.length;) {
            bareLink.lastIndex = at;
            if (at >= link && bareLink.test(part)) link = bareLink.lastIndex;
            const found = (part[at] === "@" || part[at] === ":" && at >= link) && longest.find(({ label }) => part.startsWith(label, at) &&
                (part[at] === ":" || !goesOn.test(part.slice(at + label.length))));
            // The rest of a token that the text already has, such as "<:frog:1>".
            const token = !found && part[at] === "<" && emojiStart.exec(part.slice(at));
            if (token) {
                wire += token[0];
                at += token[0].length;
                continue;
            }
            wire += found ? found.token : part[at];
            at += found ? found.label.length : 1;
        }
        return wire;
    });
}

// What an edit starts with. Whatever would not come back exactly as it was,
// such as a mention of somebody who is gone, keeps its own form.
export function mentionDraft(text: string, names: Names | undefined): { text: string; picked: Picked[]; } {
    const picked: Picked[] = [];
    if (!names) return { text, picked };
    const shown = outsideCode(text, part => part.replace(tokens, (token, sign, id) => {
        const name = known(names, sign, id);
        if (name === undefined) return token;
        const { label } = pickMention(picked, name, token);
        return label;
    }).replace(emojiTokens, (token, _name, id) => {
        const own = emojiLabels(names.emoji?.list).find(({ emoji }) => emoji.id === id);
        if (!own) return token;
        // With the token of the text, whatever the emoji is called now.
        if (!picked.some(({ label }) => label === own.label)) picked.push({ label: own.label, token });
        return own.label;
    }));
    return mentionWire(shown, picked) === text ? { text: shown, picked } : { text, picked: [] };
}

// Two roles can have one name, and a member can take the old name of another.
// The label of the second says that it is not the first. A backtick or backslash
// in a name would begin code around it.
export function pickMention(picked: Picked[], name: string, token: string): Picked {
    for (let count = 1; ; count++) {
        const label = "@" + name.replace(/[`\\]/g, "") + (count > 1 ? ` (${count})` : "");
        const taken = picked.find(entry => entry.label === label);
        // A role can be named like the mention of all members.
        if (label === "@everyone" || label === "@here" || taken && taken.token !== token) continue;
        if (!taken) picked.push({ label, token });
        return { label, token };
    }
}

const folded = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const LIMIT = 10;

// As in Discord: from two letters, and first the names that begin with them.
export function suggestEmoji(query: string, view: EmojiView | undefined): Suggestion[] {
    const wanted = query.toLowerCase();
    if (!/^\w{2,}$/.test(wanted)) return [];
    const found = emojiLabels(view?.list).map(entry => ({ ...entry, at: entry.emoji.name.toLowerCase().indexOf(wanted) })).filter(({ at }) => at >= 0);
    return found.sort((a, b) => Math.sign(a.at) - Math.sign(b.at) || a.label.localeCompare(b.label)).slice(0, LIMIT)
        .map(({ emoji, label }) => ({ kind: "emoji", id: emoji.id, name: emoji.name, label, emoji }));
}

// As in Discord: at most ten, members first, and only the beginning of a role's
// name. An empty query begins with whoever wrote last.
export function suggestMentions(query: string, names: Names, all: boolean, recent: string[] = []): Suggestion[] {
    const wanted = folded(query);
    const rank = ({ name, profile }: Member) => {
        const own = [name, profile?.global_name, profile?.username].flatMap(text => text ? [folded(text)] : []);
        return own.some(text => text.startsWith(wanted)) ? 0 : own.some(text => text.split(/[\s._-]+/).some(word => word.startsWith(wanted))) ? 1 :
            own.some(text => text.includes(wanted)) ? 2 : undefined;
    };
    const order = new Map(recent.map((id, i) => [id, i]));
    const place = (id: string) => order.get(id) ?? recent.length;
    const members = Array.from(names.members, ([id, member]) => ({ id, member, rank: rank(member) }))
        .filter(entry => entry.rank !== undefined)
        .sort((a, b) => a.rank! - b.rank! || place(a.member.id) - place(b.member.id) || a.member.name.localeCompare(b.member.name) || (a.id < b.id ? -1 : 1))
        .map(({ id, member }): Suggestion => ({ kind: "member", id: member.id, name: member.name, token: `<@${id}>`, member }));
    if (!all) return members.slice(0, LIMIT);
    const everyone: Suggestion[] = "everyone".startsWith(wanted) ? [{ kind: "everyone", id: "everyone", name: "everyone" }] : [];
    const roles = Array.from(names.roles, ([id, role]): Suggestion => ({ kind: "role", id: role.id, name: role.name, token: `<@&${id}>`, role }))
        .filter(({ name }) => folded(name).startsWith(wanted));
    return [...members, ...everyone, ...roles].slice(0, LIMIT);
}
