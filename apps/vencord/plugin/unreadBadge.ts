// Whether a community icon shows unread messages. This is the last state its
// open view knew. It lives in memory only and never enters Discord's stores.
const unread = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

export function setUnreadBadge(accountId: string, address: string, value: boolean) {
    const badges = unread.get(accountId);
    if (Boolean(badges?.has(address)) === value) return;
    if (value) {
        if (badges) badges.add(address);
        else unread.set(accountId, new Set([address]));
    } else {
        badges?.delete(address);
        if (!badges?.size) unread.delete(accountId);
    }
    for (const notify of listeners) notify();
}

export function hasUnreadBadge(accountId: string, address: string) {
    return unread.get(accountId)?.has(address) ?? false;
}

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
