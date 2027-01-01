// Whether a community icon shows unread messages, and how many mention the member. This is the last state its
// open view knew. It lives in memory only and never enters Discord's stores.
const unread = new Map<string, Map<string, { unread: boolean; mentions: number; }>>();
const listeners = new Set<() => void>();

export function setUnreadBadge(accountId: string, address: string, value: boolean, mentions = 0) {
    const badges = unread.get(accountId), old = badges?.get(address);
    if (Boolean(old?.unread) === value && (old?.mentions ?? 0) === mentions) return;
    if (value || mentions) {
        const badge = { unread: value, mentions };
        if (badges) badges.set(address, badge);
        else unread.set(accountId, new Map([[address, badge]]));
    } else {
        badges?.delete(address);
        if (!badges?.size) unread.delete(accountId);
    }
    for (const notify of listeners) notify();
}

export function hasUnreadBadge(accountId: string, address: string) {
    return unread.get(accountId)?.get(address)?.unread ?? false;
}

export function mentionBadge(accountId: string, address: string) {
    return unread.get(accountId)?.get(address)?.mentions ?? 0;
}

// The host counts up to 100, which means 100 or more.
export const mentionCount = (count: number) => count > 99 ? "99+" : String(count);
export const mentionLabel = (count: number) => mentionCount(count) + (count === 1 ? " mention" : " mentions");

export function keepUnreadBadgesOf(accountId?: string) {
    const kept = accountId === undefined ? undefined : unread.get(accountId);
    if (unread.size === Number(!!kept)) return;
    unread.clear();
    if (kept && accountId !== undefined) unread.set(accountId, kept);
    for (const notify of listeners) notify();
}

export function forgetUnreadBadges(address: string) {
    for (const accountId of unread.keys()) setUnreadBadge(accountId, address, false);
}

export function subscribeUnreadBadges(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
