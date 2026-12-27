// What the channel pages compute, without a view.
import type { ForumTag } from "./forum";
import type { ChannelChanges, Place, StoredChannel } from "./membershipChannelEditor";

export interface ChannelDraft {
    name: string;
    announcement: boolean;
    topic: string;
    slowmode: number;
    guidelines: string;
    tags: ForumTag[];
}

export function draftOf(channel: StoredChannel): ChannelDraft {
    return {
        name: channel.name, announcement: channel.type === "announcement", topic: channel.topic ?? "", slowmode: channel.slowmode,
        guidelines: channel.forum?.guidelines ?? "", tags: channel.forum?.tags ?? []
    };
}

const trimTags = (tags: ForumTag[]) => tags.map(tag => ({ ...tag, name: tag.name.trim() }));
const sameTags = (one: ForumTag[], other: ForumTag[]) => one.length === other.length && one.every((tag, index) => {
    const { id, name, required, restricted } = other[index];
    return tag.id === id && tag.name.trim() === name.trim() && tag.required === required && tag.restricted === restricted;
});

// Each changed value with the one it replaces, exactly as stored. Spaces at the
// ends are never saved, so they are no change.
export function channelChanges(base: StoredChannel, draft: ChannelDraft): ChannelChanges {
    const changes: ChannelChanges = {};
    const name = draft.name.trim(), topic = draft.topic.trim() || null, guidelines = draft.guidelines.trim();
    if (name !== base.name.trim()) changes.name = { from: base.name, to: name };
    if ((base.type === "text" || base.type === "announcement") && draft.announcement !== (base.type === "announcement")) {
        changes.type = { from: base.type, to: draft.announcement ? "announcement" : "text" };
    }
    if (topic !== (base.topic?.trim() || null)) changes.topic = { from: base.topic, to: topic };
    if (draft.slowmode !== base.slowmode) changes.slowmode = { from: base.slowmode, to: draft.slowmode };
    if (base.forum && guidelines !== base.forum.guidelines.trim()) changes.guidelines = { from: base.forum.guidelines, to: guidelines };
    if (base.forum && !sameTags(draft.tags, base.forum.tags)) changes.tags = { from: base.forum.tags, to: trimTags(draft.tags) };
    return changes;
}

export function applyChanges(base: StoredChannel, changes: ChannelChanges): StoredChannel {
    return {
        ...base, name: changes.name?.to ?? base.name, type: changes.type?.to ?? base.type, slowmode: changes.slowmode?.to ?? base.slowmode,
        topic: changes.topic ? changes.topic.to : base.topic,
        forum: base.forum && { guidelines: changes.guidelines?.to ?? base.forum.guidelines, tags: changes.tags?.to ?? base.forum.tags }
    };
}

// What this member's changes start from after a save whose answer was lost: the
// lost values that the host has now, and otherwise the old ones. Whatever else
// is different was changed by somebody else, and the host must say so.
export function startAfter(before: StoredChannel, lost: ChannelChanges, latest: StoredChannel): StoredChannel {
    const missing = channelChanges(latest, draftOf(applyChanges(before, lost)));
    return applyChanges(before, Object.fromEntries(Object.entries(lost).filter(([key]) => !(key in missing))));
}

// After a save: what was sent, as it was stored, and what was typed meanwhile
// exactly as it was typed.
export function afterSave(draft: ChannelDraft, sent: ChannelDraft, saved: StoredChannel): ChannelDraft {
    const stored = draftOf(saved);
    const now = <K extends keyof ChannelDraft>(key: K) => draft[key] === sent[key] ? stored[key] : draft[key];
    return {
        name: now("name"), announcement: now("announcement"), topic: now("topic"), slowmode: now("slowmode"),
        guidelines: now("guidelines"), tags: now("tags")
    };
}

// Take everything from the host except what this member has changed since.
export function mergeChannel(draft: ChannelDraft, before: StoredChannel, after: StoredChannel): ChannelDraft {
    const mine = channelChanges(before, draft), theirs = draftOf(after);
    return {
        name: mine.name ? draft.name : theirs.name, announcement: mine.type ? draft.announcement : theirs.announcement,
        topic: mine.topic ? draft.topic : theirs.topic, slowmode: mine.slowmode ? draft.slowmode : theirs.slowmode,
        guidelines: mine.guidelines ? draft.guidelines : theirs.guidelines, tags: mine.tags ? draft.tags : theirs.tags
    };
}

interface Listed { id: string; }
interface ListedChannel extends Listed { categoryId?: string; }

export function siblings<T extends ListedChannel>(channels: T[], parent: string | null) {
    return channels.filter(channel => (channel.categoryId ?? null) === parent);
}

// Where an entry is in a list that has its category's channels, or all
// categories, in order.
export function placeIn(list: Listed[], parent: string | null, id: string): Place {
    const index = list.findIndex(entry => entry.id === id);
    return { parent, after: list[index - 1]?.id ?? null };
}

// One step up or down, or undefined at the end of the list.
export function step(list: Listed[], parent: string | null, id: string, by: -1 | 1): Place | undefined {
    const index = list.findIndex(entry => entry.id === id);
    if (index < 0 || index + by < 0 || index + by >= list.length) return undefined;
    return { parent, after: (by < 0 ? list[index - 2] : list[index + 1])?.id ?? null };
}

export function atEnd(list: Listed[], parent: string | null): Place {
    return { parent, after: list.at(-1)?.id ?? null };
}
