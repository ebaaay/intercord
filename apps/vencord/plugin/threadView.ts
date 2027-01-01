import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import { forum as ForumApi, privateThreads } from "./api";
import type { Draft } from "./draft";
import type { ForumMessage, ForumThread } from "./forum";
import { isThreadPage, type LoadedThread, prependReplies, refreshThread } from "./forumThreadPages";
import type { OlderState } from "./LoadOlder";
import { mentionWire } from "./mentions";
import { RateLimitedResponse, unlessLimited } from "./rateLimit";
import type { Room } from "./room";
import { useClosing } from "./threadClosing";

// While the host announces every change of the open thread, one read a minute is
// enough. Public threads have no notices, so an idle client reads them again.
const ANNOUNCED_MS = 55_000;

// The messages of one open thread. `lost` runs when this member can't read it any
// more, whether it is gone or they are out: the host does not say which.
export function useThread({ address, server, channel, session, liveKey, forumRefresh, revoked }: Room, opened: ForumThread, lost: () => void) {
    const { origin, id } = server, visit = session?.visit;
    const place = [address, origin, id, channel.id, opened.id] as const;
    const [loaded, setLoaded] = useState<LoadedThread>();
    const [offline, setOffline] = useState(false);
    // Goes up with each answer, so that what belongs to the thread is read again too.
    const [reads, setReads] = useState(0);
    const [older, setOlder] = useState<OlderState>("idle");
    const latest = useRef({ lost, revoked });
    latest.current = { lost, revoked };
    // One reader for the whole visit of this thread. A newer read makes an older answer worthless.
    const reader = useMemo(() => ({ open: false, turn: 0, readAt: -Infinity, restUntil: 0, announced: false, failed: false }), []);

    function end(result: "missing" | "revoked") {
        reader.open = false;
        reader.turn++;
        setLoaded(undefined);
        if (result === "missing") latest.current.lost();
        else latest.current.revoked();
    }
    async function load() {
        if (!ForumApi || !visit || !reader.open) return;
        const turn = ++reader.turn;
        reader.failed = false;
        reader.readAt = performance.now();
        try {
            const result = unlessLimited(await ForumApi.forumThread(...place, visit));
            if (!reader.open || turn !== reader.turn) return;
            if (result === "missing" || result === "revoked") return end(result);
            if (result === "expired") throw new Error("Unexpected thread response");
            reader.restUntil = 0;
            setLoaded(old => refreshThread(old, result));
            setReads(count => count + 1);
            setOffline(false);
        } catch (error) {
            if (!reader.open || turn !== reader.turn) return;
            if (error instanceof RateLimitedResponse) reader.restUntil = error.limited.until;
            reader.failed = true;
            session?.check();
            setOffline(true);
        }
    }
    function look(idle?: boolean) {
        if (document.hidden || performance.now() < reader.restUntil) return;
        if (idle && !reader.failed && reader.announced && performance.now() - reader.readAt < ANNOUNCED_MS) return;
        void load();
    }

    useEffect(() => {
        reader.open = true;
        void load();
        return () => {
            reader.open = false;
            reader.turn++;
        };
    }, []);
    useEffect(() => {
        if (!forumRefresh) return;
        forumRefresh.current = look;
        return () => { forumRefresh.current = () => {}; };
    }, [forumRefresh]);
    useEffect(() => {
        const live = privateThreads;
        if (!live || !liveKey || !server.privateThreadNotices || opened.visibility !== "private") return;
        let stopped = false;
        async function follow() {
            try {
                let notice = await live!.watchThread(liveKey!, opened.id);
                while (!stopped && notice !== "closed") {
                    if (notice !== "idle") reader.announced = notice === "refresh";
                    // Nothing of it may stay on the screen until another answer.
                    if (notice === "gone" && reader.open) return end("missing");
                    if (notice === "refresh") void load();
                    notice = await live!.nextThread(liveKey!, opened.id);
                }
            } catch {
                // The idle reads go on.
            }
            if (!stopped) reader.announced = false;
        }
        void follow();
        return () => {
            stopped = true;
            reader.announced = false;
            live.unwatchThread(liveKey, opened.id).catch(() => {});
        };
    }, [liveKey, opened.id, !!server.privateThreadNotices]);

    const cursor = loaded?.nextCursor ?? undefined;
    const paged = useRef(false);
    async function loadOlder(capture: () => void) {
        if (!ForumApi || !visit || cursor === undefined || older === "loading") return;
        paged.current = true;
        setOlder("loading");
        try {
            const result = unlessLimited(await ForumApi.forumThread(...place, visit, cursor));
            if (!reader.open) return;
            if (result === "missing" || result === "revoked") return end(result);
            // The host no longer knows this place, so start again from the newest page.
            if (result === "expired") {
                setLoaded(undefined);
                setOlder("restarted");
                return void load();
            }
            if (!isThreadPage(result)) throw new Error("Thread pages unavailable");
            capture();
            setLoaded(old => prependReplies(old, cursor, result));
            setOlder(result.nextCursor === null ? "end" : "idle");
        } catch {
            if (!reader.open) return;
            session?.check();
            setOlder("failed");
        }
    }

    async function send({ text, picked }: Draft, nonce: string) {
        const content = mentionWire(text, picked);
        try {
            const { thread, message } = unlessLimited(await ForumApi!.forumReply(...place, { nonce, content }, visit));
            if (message.authorId !== session?.memberId) {
                session?.disconnect();
                throw new Error("Unexpected sender");
            }
            if (!reader.open) return;
            setLoaded(old => old && {
                ...old, thread, replies: old.replies.some(reply => reply.id === message.id) ? old.replies : [...old.replies, message]
            });
        } catch (error) {
            session?.check();
            throw error;
        } finally {
            // Also so that a read from before the reply can't take it away again.
            void load();
        }
    }
    const thread = loaded?.thread ?? opened;
    useClosing([thread], look);
    // The first message has its place above the oldest reply, once that is here.
    const messages: ForumMessage[] | undefined = useMemo(() => loaded && (loaded.nextCursor === null ? [loaded.starter, ...loaded.replies] : loaded.replies), [loaded]);
    return {
        thread, messages, offline, older, send, reads, reload: load,
        loadOlder: cursor !== undefined || paged.current && older === "end" ? loadOlder : undefined,
        changed(next: ForumThread) {
            setLoaded(old => old && { ...old, thread: next });
            void load();
        }
    };
}

// The same change again after a lost answer keeps its nonce, so the host makes it once.
export function useThreadUpdate({ address, server, channel, session }: Room, thread: ForumThread) {
    const attempt = useRef<{ key: string; nonce: string; changes: Partial<ForumThread>; } | undefined>(undefined);
    const busy = useRef(false);
    const open = useRef(false);
    useLayoutEffect(() => {
        open.current = true;
        return () => { open.current = false; };
    }, []);
    useLayoutEffect(() => {
        // What an unclear answer asked for has happened, so the same change later is a new
        // one. The old nonce would only bring back the old answer.
        const wanted = attempt.current?.changes;
        if (wanted && (["locked", "archived", "invitable", "autoArchive"] as const).every(key => wanted[key] === undefined || wanted[key] === thread[key])) attempt.current = undefined;
    }, [thread]);
    return async (changes: { locked?: boolean; archived?: boolean; invitable?: boolean; autoArchive?: number; }, done: (thread: ForumThread) => void) => {
        if (busy.current || !ForumApi || !session) return;
        busy.current = true;
        const key = JSON.stringify(changes);
        const nonce = attempt.current?.key === key ? attempt.current.nonce : crypto.randomUUID();
        attempt.current = { key, nonce, changes };
        try {
            const result = unlessLimited(await ForumApi.forumUpdate(address, server.origin, server.id, channel.id, thread.id, { nonce, ...changes }, session.visit));
            attempt.current = undefined;
            if (open.current) done(result.thread);
        } finally {
            busy.current = false;
        }
    };
}
