import type { ThreadNews } from "./liveBridge";

// Which private threads have something new, with their channels. It begins empty
// with each visit, because hosts keep no marks for threads. Only IDs are kept.
export type NewThreads = ReadonlyMap<string, string>;

const MAX_THREADS = 200;

export function heard(news: NewThreads, { threads }: ThreadNews): NewThreads {
    const fresh = threads.filter(([id, channel]) => news.get(id) !== channel);
    if (!fresh.length) return news;
    return new Map([...news, ...fresh.map(([id, channel]) => [id, channel] as const)].slice(-MAX_THREADS));
}

// Nobody tells a member that they were removed from a thread, so a thread that is
// missing from a newer list of its channel loses its mark.
export function listed(news: NewThreads, channel: string, ids: readonly string[]): NewThreads {
    return only(news, (id, place) => place !== channel || ids.includes(id));
}

export function only(news: NewThreads, keep: (id: string, channel: string) => boolean): NewThreads {
    const kept = Array.from(news).filter(([id, channel]) => keep(id, channel));
    return kept.length === news.size ? news : new Map(kept);
}
