// Discord's own row draws the links, asks before it opens an unknown site and shows the
// real host when a text could hide it. Text that Discord would turn into something else
// of its own (a mention, an invite, a channel or a link to another app) stays plain text.
const HIDDEN = "\u200b";
const OTHER_LINKS = /https?:\/\/\S+|\b(?:discord|steam|mailto|tel|sms):(?=\S)|\bdiscord\.gg(?=\/)/gi;
// Discord would look these up as channels and messages of its own.
const CHANNEL_LINKS = /https?:(?=\/\/(?:[^\s/]*\.)?discord(?:app)?\.com\/channels\/)/gi;

// A row that draws the names of a community itself keeps the mentions, see MentionText.tsx.
// The same goes for custom emoji.
export function plainMarkup(content: string, links: boolean, mentions = false) {
    return content.replace(mentions ? /<(?=[@#:/at])(?!@[!&]?\d+>|a?:\w+:\d+>)/g : /<(?=[@#:/at])/g, "<" + HIDDEN).replace(OTHER_LINKS, found =>
        /^http/i.test(found) ? found.replace(links ? CHANNEL_LINKS : /https?:/gi, "$&" + HIDDEN) : found + HIDDEN);
}

// The web link that an event belongs to, if any. Quotes and every other address stay closed.
export function webLink(target: EventTarget | null) {
    const link = (target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
    if (!link || link.closest(".ic-quote")) return;
    return link.protocol === "https:" || link.protocol === "http:" ? link : undefined;
}
