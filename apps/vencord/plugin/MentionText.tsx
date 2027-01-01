import { Parser } from "@webpack/common";
import type { CSSProperties, ReactNode } from "react";

import { CustomEmoji } from "./CustomEmoji";
import { emojiToken, type Mentions, mentionName, type Names, namedText } from "./mentions";

interface State { key?: string | number; intercord?: { names: Names; mentions?: Mentions; }; }
interface Pill { type: string; content: string; color?: string | null; }
type Rule = Record<string, unknown>;
interface Emoji { type: string; id: string; name: string; jumboable?: boolean; }
const customEmoji = new RegExp("^" + emojiToken.source);

// Discord's own rules for a message, with the names of a community in place of
// its lookup by ID. That one asks Discord's stores and opens Discord's profiles.
// Code is taken out before this rule, so a mention in it stays as it is.
export function mentionRules(rules: Record<string, Rule>): Record<string, Rule> {
    return {
        ...rules,
        customEmoji: {
            ...rules.customEmoji,
            match: (text: string) => customEmoji.exec(text),
            parse: ([, name, id]: string[]): Emoji => ({ type: "customEmoji", id, name }),
            react({ id, name, jumboable }: Emoji, _output: unknown, { key, intercord }: State): ReactNode {
                const view = intercord?.names.emoji;
                return view ? <CustomEmoji key={key} id={id} name={name} jumbo={jumboable} view={view} /> : `:${name}:`;
            }
        },
        roleMention: { ...rules.roleMention, match: () => null },
        mention: {
            ...rules.mention,
            match: (text: string) => /^<@([!&]?)(\d+)>|^@(?:everyone|here)/.exec(text),
            parse([token, sign, id]: string[], _parse: unknown, { intercord }: State): Pill {
                const plain = { type: "text", content: id === undefined ? token : mentionName(intercord!.names, sign, id) };
                const { names, mentions } = intercord!;
                if (id === undefined) return token === "@everyone" && mentions?.everyone ? { ...plain, type: "mention" } : plain;
                if (sign !== "&") return { ...plain, type: "mention" };
                // Without the right to mention a role, its name is only text.
                const role = names.roles.get(id);
                return role && mentions?.roles.includes(role.id) ? { ...plain, type: "mention", color: role.color } : plain;
            },
            react({ content, color }: Pill, _output: unknown, { key }: State): ReactNode {
                return <span key={key} className="mention ic-mention" style={color ? { "--ic-mention": color } as CSSProperties : undefined}><bdi>{content}</bdi></span>;
            }
        }
    };
}

interface Part { type: string; content?: unknown; jumboable?: boolean; }

// As in Discord: a message of at most 30 emoji and nothing else shows them large.
export function enlarge(parts: Part[]) {
    const emoji = parts.filter(({ type }) => type === "emoji" || type === "customEmoji");
    if (emoji.length <= 30 && parts.every(part => emoji.includes(part) || typeof part.content === "string" && !part.content.trim())) {
        for (const part of emoji) part.jumboable = true;
    }
    return parts;
}

// The parser's own types leave out its last argument, which sees the parts before they are drawn.
type Parse = (content: string, inline: boolean, state: object, change: typeof enlarge) => ReactNode;
let parse: Parse | undefined;

// What a row shows for a text with a mention or a custom emoji. If Discord's parser has changed,
// the text comes without its formatting, but never with a bare ID.
export function mentionContent(text: string, raw: string, names: Names, mentions: Mentions | undefined, ids: { channelId: string; messageId: string; }): ReactNode {
    try {
        parse ??= Parser.reactParserFor(mentionRules(Parser.defaultRules as unknown as Record<string, Rule>)) as Parse;
        return parse(text, true, {
            ...ids, allowLinks: true, allowHeading: true, allowList: true, previewLinkTarget: true, disableAutoBlockNewlines: true,
            mentionChannels: [], soundboardSounds: [], intercord: { names, mentions }
        }, enlarge);
    } catch {
        return namedText(raw, names);
    }
}
