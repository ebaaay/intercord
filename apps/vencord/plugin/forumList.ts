import { useEffect, useRef, useState } from "@webpack/common";

import { forum as ForumApi } from "./api";
import { ForbiddenResponse, UnauthorizedResponse, type Member } from "./chat";
import { parseForumList, type ForumPage, type ForumVisibility } from "./forum";
import { RateLimitedResponse, unlessLimited } from "./rateLimit";
import type { Room } from "./room";

export function forumMemberName(members: Member[], id: string) {
    return members.find(member => member.id === id)?.name ?? "Member " + id.slice(2, 10);
}

export function useForum(room: Room, tag: string, sort: "latest" | "created", visibility: ForumVisibility, archived: boolean) {
    const { address, server: { origin, id }, channel, session, revoked } = room;
    const currentTag = tag || undefined;
    const queryKey = JSON.stringify([address, origin, id, channel.id, currentTag ?? null, sort, archived, visibility]);
    const available = !!ForumApi && !!session;
    const [state, setState] = useState<{ key: string; status: "loading" | "ready" | "offline"; page?: ForumPage; }>();
    const [loadingMore, setLoadingMore] = useState(false);
    const loadingMoreRef = useRef(false);
    const reload = useRef<(idle?: boolean) => void>(() => {});
    const extended = useRef(false);
    const requestGeneration = useRef(0);
    // Until when the host wants no more reads. Any answer from it ends that.
    const restUntil = useRef(0);

    useEffect(() => {
        let stopped = false, failed = false;
        // Nobody asked for a quiet read, so nothing shows it before its answer.
        async function load(quiet = false) {
            if (!ForumApi || !session) return;
            const generation = ++requestGeneration.current;
            failed = extended.current = false;
            loadingMoreRef.current = false;
            setLoadingMore(false);
            // Keep the current list visible while the same query is read again.
            const keepPage = (status: "loading" | "offline") => setState(old => ({
                key: queryKey, status, page: old?.key === queryKey ? old.page : undefined
            }));
            if (!quiet) keepPage("loading");
            try {
                const result = unlessLimited(await ForumApi.forumList(address, origin, id, channel.id, session.visit,
                    { ...currentTag && { tag: currentTag }, sort, ...archived && { archived: true }, visibility }));
                if (stopped || generation !== requestGeneration.current) return;
                if (result === "revoked") return revoked();
                restUntil.current = 0;
                setState({ key: queryKey, status: "ready", page: parseForumList(result) });
            } catch (error) {
                if (stopped || generation !== requestGeneration.current) return;
                if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) return revoked();
                if (error instanceof RateLimitedResponse) restUntil.current = error.limited.until;
                failed = true;
                keepPage("offline");
            }
        }
        // The host sends no notice about forum posts, so look again from time to
        // time. That starts at the first page, and must not drop loaded ones.
        reload.current = idle => {
            if (idle && performance.now() < restUntil.current) return;
            if (!idle || failed || !document.hidden && !extended.current && !loadingMoreRef.current) void load(idle);
        };
        void load();
        return () => {
            stopped = true;
            requestGeneration.current++;
            loadingMoreRef.current = false;
            reload.current = () => {};
        };
    }, [address, origin, id, channel.id, currentTag, sort, visibility, archived, session, revoked, queryKey]);

    const active = state?.key === queryKey ? state : undefined;
    const page = available ? active?.page : undefined;
    const offline = available && active?.status === "offline";
    const loading = available && (!active || active.status === "loading");

    async function loadMore() {
        if (!available || !page?.nextCursor || loading || loadingMoreRef.current) return;
        // A quiet read under way starts at the first page, so its answer is too late.
        const generation = ++requestGeneration.current;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        try {
            const result = unlessLimited(await ForumApi!.forumList(address, origin, id, channel.id, session!.visit,
                { ...currentTag && { tag: currentTag }, sort, ...archived && { archived: true }, visibility, cursor: page.nextCursor }));
            if (generation !== requestGeneration.current) return;
            if (result === "revoked") return revoked();
            const parsed = parseForumList(result);
            const existing = new Set(page.threads.map(({ thread }) => thread.id));
            if (parsed.threads.some(({ thread }) => existing.has(thread.id))) {
                throw new Error("Duplicate forum thread");
            }
            restUntil.current = 0;
            extended.current = true;
            setState({ key: queryKey, status: "ready", page: {
                threads: [...page.threads, ...parsed.threads], nextCursor: parsed.nextCursor
            } });
        } catch (error) {
            if (generation !== requestGeneration.current) return;
            if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) return revoked();
            if (error instanceof RateLimitedResponse) restUntil.current = error.limited.until;
            setState({ key: queryKey, status: "offline", page });
        } finally {
            if (generation === requestGeneration.current) {
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
        }
    }
    function remove(threadId: string) {
        setState(old => old?.page ? {
            ...old, page: { ...old.page, threads: old.page.threads.filter(({ thread }) => thread.id !== threadId) }
        } : old);
    }
    return { page, offline, loading, loadingMore, reload, loadMore, remove };
}
