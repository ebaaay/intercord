import { Button } from "@components/Button";
import { ScrollerAuto, useLayoutEffect, useRef, useState } from "@webpack/common";

import { memberSearch } from "./api";
import type { Message } from "./chat";
import { escapeFirst } from "./messageKeys";
import { forumMemberName } from "./memberProfile";
import { namedText } from "./mentions";
import type { SearchQuery, SearchResult } from "./membershipSearch";
import type { Room } from "./room";
import { MessageStickers } from "./Stickers";
import { canJumpToHit, jumpToMessage, searchQuery } from "./searchQuery";

type Page = Extract<SearchResult, { messages: unknown; }>;
type View = { query?: SearchQuery; page?: Page; status?: string; busy?: boolean; };
type Job = { visit: string; query: SearchQuery; page?: Page; };

export function useMemberSearch(room: Room, loaded: Message[] | undefined) {
    const { server, session, channel } = room;
    const visit = session && server.memberSearch && memberSearch ? session.visit : undefined;
    const [input, setInput] = useState("");
    const [view, setView] = useState<View>();
    const field = useRef<HTMLInputElement>(null);
    const work = useRef<{ pending?: Job; running?: Job; latest?: Job; until: number; timer?: ReturnType<typeof setTimeout>; }>({ until: 0 }).current;
    const visible = useRef<Set<string>>(new Set());
    const currentVisit = useRef(visit);

    function clear() {
        work.latest = work.pending = undefined;
        clearTimeout(work.timer);
        work.timer = undefined;
    }

    useLayoutEffect(() => {
        if (currentVisit.current !== visit) work.until = 0;
        currentVisit.current = visit;
        setView(undefined);
        return clear;
    }, [visit, server.origin, server.id, channel.id]);

    useLayoutEffect(() => {
        if (!visit) return;
        const next = new Set(server.channels.map(row => row.id));
        const removed = [...visible.current].some(id => !next.has(id));
        visible.current = next;
        if (!removed) return;
        const query = work.latest?.query;
        if (query?.channel && !next.has(query.channel) || work.latest && (work.running || work.pending)) {
            clear();
            setView(undefined);
        } else setView(old => old?.page ? { ...old, page: {
            ...old.page, messages: old.page.messages.filter(hit => next.has(hit.channel))
        } } : old);
    }, [visit, server.channels]);

    function close() {
        clear();
        setView(undefined);
        field.current?.focus();
    }

    const open = !!visit && !!view;
    useLayoutEffect(() => open ? escapeFirst("search", close) : undefined, [open]);

    async function pump() {
        const job = work.pending;
        if (work.running || !job || !memberSearch) return;
        const wait = work.until - performance.now();
        if (wait > 0) {
            setView({ ...job, busy: true, status: `Too many searches. Retrying in ${Math.ceil(wait / 1000)} seconds.` });
            work.timer ??= setTimeout(() => { work.timer = undefined; void pump(); }, Math.ceil(wait));
            return;
        }
        work.pending = undefined;
        work.running = job;
        setView({ ...job, busy: true });
        try {
            const result = await memberSearch(job.visit, job.query);
            if ("wait" in result && job.visit === currentVisit.current) work.until = performance.now() + result.wait * 1000;
            if (work.latest !== job) return;
            if ("wait" in result) {
                setView({ ...job, status: `Too many searches. Try again in ${result.wait} seconds.` });
            } else if ("error" in result) {
                setView({ ...job, status: "Search supports up to ten different words." });
            } else {
                const existing = job.page?.messages ?? [];
                setView({ query: job.query, page: { ...result, messages: [...existing, ...result.messages.filter(
                    hit => visible.current.has(hit.channel) && !existing.some(row => row.channel === hit.channel && row.id === hit.id)
                )] } });
            }
        } catch {
            if (work.latest === job) setView({ ...job, status: "Couldn’t search messages. Try again." });
        } finally {
            work.running = undefined;
            void pump();
        }
    }

    function run(query: SearchQuery, page?: Page) {
        if (!visit) return;
        const job = { visit, query: server.memberMessageStickers ? { ...query, with: ["stickers"] as ["stickers"] } : query, page };
        work.latest = work.pending = job;
        setView({ query, page, busy: true });
        void pump();
    }

    function submit(query = searchQuery(input, server.members, server.channels)) {
        const text = query?.content;
        const status = !query ? "Enter words or choose an unambiguous from: or in: filter." :
            text && [...text].length > 1024 ? "Search supports up to 1,024 characters." :
            text && !/[\p{L}\p{N}\p{Nl}]/u.test(text.replace(/<[@#][^>]*>/g, "").normalize("NFKD")) ? "Enter at least one searchable word." : undefined;
        if (query && !status) run(query);
        else {
            clear();
            setView({ query, status });
        }
    }

    const hits = view?.page?.messages.filter(hit => server.channels.some(row => row.id === hit.channel));
    const query = view?.query;
    const status = view?.status ?? (view?.busy ? "Searching…" : hits?.length ? `${hits.length} results shown` :
        view?.page?.next ? "No results on this page. Load more to keep searching." : "No results found.");
    const panel = open && <ScrollerAuto className="ic-members ic-search-results">
        <section aria-label="Search Results">
            <header><strong>Search Results</strong> <Button size="small" onClick={close}>Close</Button></header>
            <div aria-label="Search query">
                {query?.content && <bdi>{query.content}</bdi>}
                {query?.author && <div>From <bdi>{forumMemberName(server.members, query.author)}</bdi></div>}
                {query?.channel && <div>In <bdi>#{server.channels.find(c => c.id === query.channel)?.name}</bdi></div>}
            </div>
            <p role="status">{view?.page && view.status ? `${hits?.length ?? 0} results shown` : status}</p>
            {hits?.map(hit => <article key={hit.channel + ":" + hit.id}>
                <div><bdi>{forumMemberName(server.members, hit.authorId)}</bdi> · <bdi>#{server.channels.find(c => c.id === hit.channel)?.name}</bdi></div>
                <time dateTime={hit.createdAt}>{new Date(hit.createdAt).toLocaleString()}</time>
                <div><bdi>{namedText(hit.content, room.names) || hit.attachments?.map(file => file.filename).join(", ")}</bdi></div>
                {room.stickers && hit.stickers && <MessageStickers stickers={hit.stickers} view={room.stickers} />}
                {canJumpToHit(hit, channel.id, loaded ?? []) && <Button size="small" onClick={() => jumpToMessage(hit.id)}>Jump</Button>}
            </article>)}
            {view?.page && view.status && <p role="status">{view.status}</p>}
            {view?.page?.next && query && <Button size="small" disabled={view.busy} onClick={() => {
                if (view.page?.next) run({ ...query, before: view.page.next }, view.page);
            }}>Load more</Button>}
        </section>
    </ScrollerAuto>;

    return { enabled: !!visit, field, input, setInput, close, submit, panel };
}
