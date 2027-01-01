import { useEffect, useMemo, useRef, useState } from "@webpack/common";

import { forum as ForumApi, privateThreads } from "./api";
import type { ForumMessage, ForumThread } from "./forum";
import { isThreadPage, type LoadedThread, prependReplies, refreshThread } from "./forumThreadPages";
import type { OlderState } from "./LoadOlder";
import { RateLimitedResponse, unlessLimited } from "./rateLimit";
import type { Room } from "./room";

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

    const thread = loaded?.thread ?? opened;
    // The first message has its place above the oldest reply, once that is here.
    const messages: ForumMessage[] | undefined = useMemo(() => loaded && (loaded.nextCursor === null ? [loaded.starter, ...loaded.replies] : loaded.replies), [loaded]);
    return {
        thread, messages, offline, older, reload: load,
        loadOlder: cursor !== undefined || paged.current && older === "end" ? loadOlder : undefined
    };
}
