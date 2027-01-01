import { useEffect, useMemo, useRef, useState } from "@webpack/common";

import { privateThreads } from "./api";
import { discordText } from "./discordText";
import type { ForumThread } from "./forum";
import type { ThreadChange, ThreadMembers } from "./membershipThreads";
import { limitText, RateLimitedResponse, unlessLimited } from "./rateLimit";
import type { Room } from "./room";

interface Attempt { present: boolean; membership: string; requestId: string; }

// What to tell after a change that did not go through. Nothing after one that did.
export function changeProblem(result: ThreadChange, name: string) {
    switch (result) {
        case "conflict": return `${name} left this community and came back. Choose them again.`;
        case "full": return discordText("abMwgm", "This thread has reached the maximum possible number of members.");
        case "refused": return "You don’t have permission to do this here.";
        case "missing": return `${name} can’t be in this thread, because they can’t see its channel or have left.`;
    }
}

// Who is in the open private thread, read again with each of its changes.
export function useThreadMembers({ address, server, channel, session, revoked }: Room, thread: ForumThread, reads: number, lost: () => void) {
    const visit = session?.visit, api = thread.visibility === "private" && visit ? privateThreads : undefined;
    const place = [address, server.origin, server.id, channel.id, thread.id] as const;
    const [list, setList] = useState<ThreadMembers>();
    const latest = useRef({ lost, revoked });
    latest.current = { lost, revoked };
    const work = useMemo(() => ({ open: false, turn: 0, attempts: new Map<string, Attempt>(), busy: new Set<string>(), leaving: undefined as string | undefined }), []);

    async function load() {
        if (!api || !work.open) return;
        const turn = ++work.turn;
        try {
            const result = unlessLimited(await api.threadMembers(...place, visit!));
            if (!work.open || turn !== work.turn) return;
            if (result === "missing" || result === "revoked") {
                work.open = false;
                setList(undefined);
                return result === "missing" ? latest.current.lost() : latest.current.revoked();
            }
            // What an unclear answer asked for has happened, so the next change is a new one.
            for (const [id, { present }] of work.attempts) if (result.members.some(member => member.id === id) === present) work.attempts.delete(id);
            setList(result);
        } catch {
            // The next change or idle read asks again, and the host decides in any case.
        }
    }
    useEffect(() => {
        work.open = true;
        return () => {
            work.open = false;
            work.turn++;
        };
    }, []);
    // The thread itself is read first.
    useEffect(() => { if (reads) void load(); }, [reads]);

    // Adds or removes somebody. A lost answer throws, and the next try sends the same
    // request: the membership that was meant and its ID.
    async function change(member: string, present: boolean): Promise<ThreadChange | "busy"> {
        if (!api || work.busy.has(member)) return "busy";
        work.busy.add(member);
        try {
            let attempt = work.attempts.get(member);
            if (attempt?.present !== present) {
                const found = unlessLimited(await api.threadMembership(...place, visit!, member));
                if (typeof found === "string") return found;
                attempt = { present, membership: found.membership, requestId: crypto.randomUUID() };
                work.attempts.set(member, attempt);
            }
            const { membership, requestId } = attempt;
            const result = unlessLimited(await api.threadMember(...place, visit!, member, present, { membership, requestId }));
            work.attempts.delete(member);
            return result;
        } catch (error) {
            session?.check();
            throw error;
        } finally {
            work.busy.delete(member);
            void load();
        }
    }
    async function leave() {
        if (!api) return;
        const requestId = work.leaving ??= crypto.randomUUID();
        const result = unlessLimited(await api.threadLeave(...place, visit!, requestId));
        work.leaving = undefined;
        if (!work.open) return;
        // Whoever is out already hears that there is no such thread.
        if (result === "changed" || result === "unchanged" || result === "missing") latest.current.lost();
        else return changeProblem(result, "");
    }
    return { list: api && list, change, leave };
}

export function unclearChange(error: unknown) {
    return error instanceof RateLimitedResponse ? limitText(error) : "Couldn’t confirm the change. Try again.";
}
