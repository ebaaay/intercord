import type { Channel } from "./chat";

// Discord components expect decimal IDs. Allocate local surrogates instead of
// handing an operator control over keys used by Discord's global stores.
let next = 1_000_000;
function allocate() {
    return String(++next);
}

export function categoryKey(channel: Channel) {
    return channel.categoryId ?? channel.category;
}

// One instance per open pin. The counter is shared so simultaneous views of
// different hosts never alias, even if all their wire and local IDs match.
export function createViewIds() {
    const records = new Map<string, string>();
    const messages = new Map<string, string>();
    function get(map: Map<string, string>, key: string) {
        let id = map.get(key);
        if (!id) {
            id = allocate();
            map.set(key, id);
        }
        return id;
    }
    return {
        guild: allocate(),
        category: (key: string) => get(records, "category:" + key),
        channel: (id: string) => get(records, "channel:" + id),
        member: (id: string) => get(records, "member:" + id),
        role: (id: string) => get(records, "role:" + id),
        message(channel: string, id: string, preview = false) {
            // Keep only recently rendered messages across channel switches.
            const key = `${preview ? "preview" : "message"}:${channel}:${id}`;
            const value = get(messages, key);
            messages.delete(key);
            messages.set(key, value);
            if (messages.size > 1024) messages.delete(messages.keys().next().value!);
            return value;
        }
    };
}

export type ViewIds = ReturnType<typeof createViewIds>;
