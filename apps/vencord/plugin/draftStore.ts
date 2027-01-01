// Unsent text of member communities, for as long as Discord's page lives. It
// survives an expired session and a closed view, and is never written to disk.
import type { Draft } from "./draft";

type Drafts = Map<string, Draft>;
type Place = { accountId: string; address: string; origin: string; id: string; };

const kept = new Map<string, { place: Place; drafts: Drafts; }>();
const key = ({ accountId, origin, id }: Place) => JSON.stringify([accountId, origin, id]);

export function keepDrafts(place: Place, drafts: Drafts) {
    const texts: Drafts = new Map();
    for (const [channel, { text, forum, reply, attachments, picked, sending, failedNonce, stickers }] of drafts) {
        const written = forum && (forum.title || forum.content || Object.values(forum.replies).some(entry => entry.text));
        if (!text && !written && !stickers) continue;
        // The host remembers a nonce per member and channel, so sending the same
        // text again cannot post it twice. A reply target or a file is not kept,
        // and without them it would be a different message.
        const nonce = reply || attachments ? undefined : sending?.nonce ?? failedNonce;
        texts.set(channel, { text, ...written && { forum }, ...picked && { picked }, ...stickers && { stickers }, ...nonce && { failedNonce: nonce } });
    }
    if (texts.size) kept.set(key(place), { place, drafts: texts });
    else kept.delete(key(place));
}

export function keptDrafts(place: Place): Drafts {
    return new Map(kept.get(key(place))?.drafts);
}

// After signing out, leaving, removing the community or changing the account.
export function dropDrafts(match: (place: Place) => boolean) {
    for (const [name, { place }] of kept) if (match(place)) kept.delete(name);
}
