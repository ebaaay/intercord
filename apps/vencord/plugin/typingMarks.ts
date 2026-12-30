import type { Message } from "./chat";
import { messageNumber } from "./membershipReadState";

export function createTyping(self: string, changed: () => void) {
    const marks = new Map<string, ReturnType<typeof setTimeout>>();
    const posted = new Map<string, number>();
    let newest: bigint | undefined;

    function drop(member: string) {
        clearTimeout(marks.get(member));
        if (marks.delete(member)) changed();
    }

    return {
        heard(members: string[]) {
            for (const member of members) {
                if (member === self || performance.now() < (posted.get(member) ?? 0)) continue;
                const known = marks.has(member);
                clearTimeout(marks.get(member));
                marks.set(member, setTimeout(() => drop(member), 10_000));
                if (!known) changed();
            }
        },
        arrived(messages: readonly Message[]) {
            const before = newest;
            newest ??= 0n;
            const now = performance.now();
            for (const [member, until] of posted) if (until <= now) posted.delete(member);
            for (const { id, authorId } of messages) {
                const number = messageNumber(id);
                if (number === undefined || before !== undefined && number <= before) continue;
                if (number > newest) newest = number;
                if (before === undefined) continue;
                // The host gathers typing marks for a second before sending them.
                posted.set(authorId, now + 2000);
                drop(authorId);
            }
        },
        members: () => [...marks.keys()],
        clear() {
            for (const timer of marks.values()) clearTimeout(timer);
            if (!marks.size) return;
            marks.clear();
            changed();
        }
    };
}
