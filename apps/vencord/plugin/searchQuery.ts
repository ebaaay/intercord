import type { Channel, Member } from "./chat";
import { forumMemberName } from "./memberProfile";
import type { SearchQuery } from "./membershipSearch";

export function searchQuery(text: string, members: Member[], channels: Channel[]): SearchQuery | undefined {
    const fields: SearchQuery = {};
    const words: string[] = [];
    const tokens = text.trim().match(/(?:from:|in:)"[^"]*"|\S+/g) ?? [];
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const filter = /^(from|in):(.*)$/.exec(token);
        if (!filter) {
            words.push(token);
            continue;
        }
        const raw = filter[2];
        const label = raw.replace(/^"(.*)"$/, "$1").replace(/^<[@#]?([^>]+)>$/, "$1");
        if (!label || label.includes('"')) return;
        if (filter[1] === "from") {
            if (fields.author) return;
            const candidates = [label];
            if (!/^["<@]/.test(raw)) {
                for (const part of tokens.slice(index + 1, index + 33)) {
                    if (/^(?:from|in):/.test(part)) break;
                    candidates.push(candidates.at(-1) + " " + part);
                }
            }
            // Match the complete longest label before interpreting trailing words.
            for (let extra = candidates.length - 1; extra >= 0; extra--) {
                const name = candidates[extra].replace(/^@/, "").toLowerCase();
                const matches = members.filter(member => member.id === candidates[extra] || member.discordId === candidates[extra] ||
                    (!raw.startsWith("@") && forumMemberName(members, member.id).toLowerCase() === name) || member.profile?.username === name);
                if (!matches.length) continue;
                if (matches.length !== 1) return;
                fields.author = matches[0].id;
                index += extra;
                break;
            }
            if (!fields.author) return;
        } else {
            const name = label.replace(/^#/, "");
            const matches = channels.filter(channel => (channel.type === "text" || channel.type === "announcement") &&
                (channel.id === name || channel.discordId === name || channel.name.toLowerCase() === name.toLowerCase()));
            if (fields.channel || matches.length !== 1) return;
            fields.channel = matches[0].id;
        }
    }
    if (words.length) fields.content = words.join(" ");
    if (fields.content || fields.author) return fields;
}

export function canJumpToHit(hit: { channel: string; id: string; }, channel: string, loaded: { id: string; }[]) {
    return hit.channel === channel && loaded.some(message => message.id === hit.id);
}

export function jumpToMessage(id: string) {
    const row = document.getElementById("ic-post-" + id);
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLElement>('[role="article"]')?.focus({ preventScroll: true });
    return !!row;
}
