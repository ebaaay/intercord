// Whether a community icon shows unread messages. This is the last state its
// open view knew. It lives in memory only and never enters Discord's stores.
const unread = new Set<string>();
const listeners = new Set<() => void>();

const key = (accountId: string, address: string) => accountId + ":" + address;

export function setUnreadBadge(accountId: string, address: string, value: boolean) {
    const id = key(accountId, address);
    if (unread.has(id) === value) return;
    if (value) unread.add(id);
    else unread.delete(id);
    for (const notify of listeners) notify();
}

export function hasUnreadBadge(accountId: string, address: string) {
    return unread.has(key(accountId, address));
}

export function subscribeUnreadBadges(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
