import { label, record } from "./validation";

// What the host found behind the first link of a message. It is the site's own word
// about itself, so it is shown as text and never trusted.
export interface LinkCard {
    url: string;
    title?: string;
    description?: string;
    site?: string;
}

const address = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#\\][^\s<>]*)?$/i;

// A list with one card, in the shape of Discord's embeds.
export function parseLinkCards(value: unknown): LinkCard[] {
    if (!Array.isArray(value) || value.length !== 1 || !record(value[0])) throw new Error("Invalid link card");
    const { type, url, title, description, provider, ...more } = value[0];
    if (type !== "link" || Object.keys(more).length || typeof url !== "string" || url.length > 2048 || !address.test(url)) throw new Error("Invalid link card");
    const card: LinkCard = { url };
    if (title !== undefined) card.title = label(title, 256);
    if (description !== undefined) card.description = label(description, 512);
    if (provider !== undefined) {
        if (!record(provider) || Object.keys(provider).length !== 1) throw new Error("Invalid link card");
        card.site = label(provider.name, 100);
    }
    if (Object.keys(card).length < 2) throw new Error("Invalid link card");
    return [card];
}

// A card that is wrong goes alone. Nobody may close a page for everybody with a link.
export function soundCards(value: unknown) {
    try {
        return { embeds: parseLinkCards(value) };
    } catch {
        return undefined;
    }
}

// An edit answers without the card. It stays only as long as its link is in the text, and
// the next page has the last word.
export function keptCards(cards: LinkCard[] | undefined, content: string) {
    return cards?.every(card => content.includes(card.url)) ? { embeds: cards } : undefined;
}

// Discord cuts a description after 350 characters.
export function shortened(text: string, limit = 350) {
    const letters = Array.from(text);
    return letters.length > limit ? letters.slice(0, limit - 1).join("").trimEnd() + "…" : text;
}
