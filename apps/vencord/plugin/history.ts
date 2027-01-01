import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import { api as Native, attachmentApi, live, memberPolls as pollApi, messageLive, webLive } from "./api";
import type { Message } from "./chat";
import { readAttachmentFile, uploadName } from "./attachment";
import { refusedByHost, stickerRefused, uploadDraftAttachments, type Draft } from "./draft";
import { keptCards } from "./linkCards";
import { type NewPoll, type Poll, PollClosed, PollPosted } from "./membershipPolls";
import { applyWishes, createWishes, grant, sameEmoji, withReactions, type Wish } from "./membershipReactions";
import { applyHistoryChanges, createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, mergeHistoryPages, refreshHistory, type TouchedMessages, touchMessages } from "./historySync";
import { AutoModBlock } from "./autoModBlock";
import { mentionWire } from "./mentions";
import { unlessLimited } from "./rateLimit";
import type { Room } from "./room";
import { refreshWhenShown } from "./shownRefresh";

// So many times a view may watch its channel again at once.
const WATCH_BURST = 3, WATCH_BURST_MS = 10_000;

export function useHistory({ address, server: { origin, id, liveDelivery, memberMessageActions, memberPins, memberMentions, memberPolls, members }, session, channel, revoked, refreshDirectory,
    attachmentReceipts, beginDelete, liveKey, messageRefresh, publicDirectory, alerts }: Room) {
    const [messages, setMessages] = useState<Message[]>();
    const [offline, setOffline] = useState(false);
    const [older, setOlder] = useState<"idle" | "loading" | "failed" | "restarted" | "end">("idle");
    const [pageAuthors, setPageAuthors] = useState<string[]>([]);
    const requestOlder = useRef<(cursor: string | undefined, capture: () => void) => void>(() => {});
    const sync = useMemo(createHistorySync, []);
    const [wished, setWished] = useState<Wish[]>([]);
    const wishes = useMemo(() => createWishes(setWished), []);
    // A host that doesn't say who may add an emoji has refused one here.
    const [addRefused, setAddRefused] = useState(false);
    const shown = useMemo(() => applyWishes(messages, wished), [messages, wished]);
    const expanded = useRef(false);
    const openEdits = useRef(0);
    const viewOpen = useRef(false);
    const pollNow = useRef<() => void>(() => {});
    const memberMode = useRef(false);
    const pageCursor = useRef<string | null | undefined>(undefined);
    const lastChange = useRef<string | undefined>(undefined);
    const announced = useRef(false);
    const [pinState, setPinState] = useState<{ allowed: boolean; change: string; }>();
    const [canPoll, setCanPoll] = useState(false);
    const [canManage, setCanManage] = useState(false);
    const [touched, setTouched] = useState<TouchedMessages>({ messages: {} });
    const people = useRef(members);
    people.current = members;
    const loaded = useRef<Message[] | undefined>(undefined);
    loaded.current = messages;
    function rememberAuthors(authors: string[]) {
        if (!authors.length) return;
        setPageAuthors(old => {
            const known = new Set(old);
            const next = [...old];
            for (const id of authors) if (!known.has(id)) {
                known.add(id);
                next.push(id);
            }
            return next.length === old.length ? old : next;
        });
    }
    const onRevoked = useRef(revoked);
    onRevoked.current = revoked;
    useLayoutEffect(() => {
        viewOpen.current = true;
        return () => { viewOpen.current = false; };
    }, []);
    useEffect(() => {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        let busy = false;
        let queued = false;
        // A read was due while the client was hidden.
        let missed = false;
        // The host no longer knows the place of the oldest row.
        let restart = false;
        let streaming = !session && !!live && !!liveDelivery;
        let webHealthy = false;
        let stopWeb: (() => void) | undefined;
        const key = crypto.randomUUID();
        function revoke() {
            viewOpen.current = false;
            stopped = true;
            clearTimeout(timer);
            sync.invalidate();
            setMessages(undefined);
            setOffline(true);
            if (streaming) live?.unwatch(key).catch(() => {});
            stopWeb?.();
            publicDirectory?.pace(false);
            streaming = false;
            onRevoked.current();
        }
        async function subscribe() {
            if (!live || !streaming) return;
            try {
                let notice = await live.watch(key, address, origin, id, channel.id);
                while (!stopped && notice !== "closed") {
                    if (notice === "revoked") return revoke();
                    if (notice === "resync") refreshDirectory.current();
                    if (notice !== "idle") poll();
                    notice = await live.nextUpdate(key);
                }
            } catch {
                // Keep history available if the native bridge is unavailable.
            } finally {
                streaming = false;
                if (!stopped) {
                    live.unwatch(key).catch(() => {});
                    poll();
                }
            }
        }
        async function poll() {
            clearTimeout(timer);
            if (stopped) return;
            missed = document.hidden;
            if (missed) return;
            if (busy) {
                queued = true;
                return;
            }
            busy = true;
            queued = false;
            let success = false;
            try {
                const accept = sync.beginRead();
                // Name the last known change once messages are loaded, and the
                // host tells what became of those outside the newest page.
                const since = loaded.current ? lastChange.current : undefined;
                const result = await (since === undefined ? Native.history(address, origin, id, channel.id, session?.visit)
                    : Native.history(address, origin, id, channel.id, session?.visit, undefined, since));
                if (stopped) return;
                if (result === "revoked") return revoke();
                if (result === "expired") throw new Error("Unexpected history response");
                if (!accept()) {
                    queued = true;
                    return;
                }
                const page = Array.isArray(result) ? result : result.messages;
                // A second member can join and post between directory polls. Don't
                // render their message against a roster that can't identify them.
                // Member history pages carry authoritative per-page authors instead.
                if (session && Array.isArray(result) && page.some(m => !people.current.some(person => person.id === m.authorId))) {
                    refreshDirectory.current();
                    return;
                }
                // New messages must not push out a row whose text is being changed.
                const keepRows = expanded.current || openEdits.current > 0 && !restart;
                let resetMemberHistory = false;
                if (!Array.isArray(result)) {
                    memberMode.current = true;
                    rememberAuthors(result.authors);
                    // A complete page, or a refreshed page beyond the cached sequence
                    // frontier, cannot be merged without hiding an unrecoverable gap.
                    // Reset to the refreshed page and keep its cursor usable.
                    resetMemberHistory = result.nextCursor === null || !!result.changes?.reset ||
                        memberHistoryRefreshHasGap(loaded.current ?? [], page);
                    if (!keepRows || resetMemberHistory) {
                        pageCursor.current = result.nextCursor;
                        if (expanded.current) setOlder(result.nextCursor === null ? "end" : "idle");
                    }
                }
                // The server returns a complete recent page, including edits and deletions.
                const keepOlder = keepRows && !resetMemberHistory &&
                    (Array.isArray(result) || result.nextCursor !== null);
                const changes = Array.isArray(result) ? undefined : result.changes;
                if (changes) {
                    lastChange.current = changes.latest;
                    setTouched(old => touchMessages(old, changes, since));
                    setCanManage(changes.canManage);
                    setCanPoll(changes.canPoll === true);
                    setPinState(changes.canPin === undefined ? undefined : { allowed: changes.canPin, change: changes.latest });
                }
                wishes.dropDone();
                setMessages(old => refreshHistory(changes ? applyHistoryChanges(old, changes) : old, page, keepOlder));
                restart = false;
                setOffline(false);
                success = true;
                if (!Array.isArray(result)) alerts?.page(channel.id, page);
            } catch {
                if (!stopped) {
                    session?.check();
                    setOffline(true);
                }
            } finally {
                busy = false;
                // A member's host may lose a notice, or have a second gateway that
                // knows nothing of this one's, so still look once a minute.
                const wait = queued ? 50 : announced.current && success ? 60_000 : 4000;
                if (!stopped && (queued || !success || !streaming && !webHealthy)) timer = setTimeout(poll, wait);
            }
        }
        let loading = false;
        setOlder(status => status === "loading" ? "idle" : status);
        requestOlder.current = async (cursor, capture) => {
            const member = memberMode.current;
            if (loading || stopped || !viewOpen.current || (member ? cursor === undefined : !channel.discordId)) return;
            loading = true;
            expanded.current = true;
            setOlder("loading");
            const accept = sync.beginPrepend();
            const failOlder = () => {
                // A newer member-page read may have replaced the cursor or reached
                // the beginning while this older request was in flight.
                const replaced = member && pageCursor.current !== cursor;
                setOlder(status => !replaced ? "failed" : status === "loading" ? "idle" : status);
            };
            try {
                let result = await Native.history(address, origin, id, channel.id, session?.visit, cursor);
                if (stopped || !viewOpen.current) return;
                if (result === "revoked") return revoke();
                if (result === "expired") {
                    // A newer read may already have replaced this place.
                    if (pageCursor.current !== cursor) return failOlder();
                    // It is lost, so go on from the newest page.
                    expanded.current = false;
                    restart = true;
                    setOlder("restarted");
                    poll();
                    return;
                }
                let accepted = accept();
                // In a busy channel, newer reads finish all the time. This page is
                // still good unless a message was edited or deleted after it was
                // read, or the loaded range has started again.
                for (let tries = 0; !accepted && tries < 3 && pageCursor.current === cursor; tries++) {
                    if (Array.isArray(result) || !result.changes) break;
                    if (result.changes.latest === lastChange.current) {
                        // The next read brings any later change to these rows.
                        accepted = true;
                        break;
                    }
                    const again = await Native.history(address, origin, id, channel.id, session?.visit, cursor);
                    if (stopped || !viewOpen.current) return;
                    if (again === "revoked") return revoke();
                    if (again === "expired") break;
                    result = again;
                }
                const page = Array.isArray(result) ? result : result.messages;
                if (session && Array.isArray(result) && page.some(m => !people.current.some(person => person.id === m.authorId))) {
                    refreshDirectory.current();
                    failOlder();
                    return;
                }
                if (!accepted) {
                    failOlder();
                    return;
                }
                capture();
                if (!Array.isArray(result)) {
                    rememberAuthors(result.authors);
                    pageCursor.current = result.nextCursor;
                }
                if (page.length) setMessages(old => old?.length ? mergeHistoryPages(page, old) : old);
                setOlder(Array.isArray(result) ? page.length < 50 ? "end" : "idle" : result.nextCursor === null ? "end" : "idle");
            } catch {
                if (!stopped) {
                    session?.check();
                    failOlder();
                }
            } finally {
                loading = false;
            }
        };
        pollNow.current = poll;
        poll();
        subscribe();
        if (publicDirectory && liveDelivery?.publicStream === 1) {
            stopWeb = webLive?.(origin, channel.id, notice => {
                if (stopped) return;
                webHealthy = notice !== "offline";
                publicDirectory.pace(webHealthy, poll);
                if (notice === "catalog" || notice === "activity") return publicDirectory.notice(notice);
                if (notice !== "event" && notice !== "create" && !document.hidden) refreshDirectory.current();
                // Guest history has no change cursor for older pages. Start them
                // again after an invalidation so stale edits or deletions cannot survive.
                // A new message changes none of them, and after a lost connection
                // the stream says whether it missed anything.
                if ((notice === "event" || notice === "resync") && expanded.current && !document.hidden) {
                    expanded.current = false;
                    sync.invalidate();
                    setOlder("restarted");
                }
                poll();
            });
        }
        const stopShown = stopWeb ? undefined : refreshWhenShown(poll, () => missed);
        return () => {
            stopped = true;
            sync.invalidate();
            pollNow.current = () => {};
            if (streaming) live?.unwatch(key).catch(() => {});
            clearTimeout(timer);
            stopWeb?.();
            publicDirectory?.pace(false);
            stopShown?.();
        };
    }, [address, origin, id, channel.id, sync, liveDelivery?.version, liveDelivery?.publicStream,
        refreshDirectory, session, publicDirectory, memberPins?.version, memberMentions?.version, memberPolls?.version]);

    // A member's live socket belongs to the directory. While it announces this
    // channel's changes, one read a minute is enough. Otherwise the four-second
    // poll goes on.
    useEffect(() => {
        const watch = messageLive;
        if (!watch || !session || !memberMessageActions || !liveKey) return;
        let stopped = false, following = false, left = false;
        // A window can come and go many times a second, and the host checks each watch.
        let started: number[] = [];
        let again: ReturnType<typeof setTimeout>;
        // A hidden view reads nothing. For a channel that nobody watches, the host
        // announces how many messages mention this member, so stop watching.
        const away = () => !!alerts && document.hidden;
        function shown() {
            clearTimeout(again);
            if (away()) {
                if (!following) return;
                left = true;
                watch!.unwatchMessages(liveKey!, channel.id).catch(() => {});
            } else if (!following) {
                const wait = started.length < WATCH_BURST ? 0 : started[0] + WATCH_BURST_MS - performance.now();
                if (wait > 0) again = setTimeout(() => { void follow(); }, wait);
                else void follow();
            }
        }
        function set(value: boolean) {
            if (announced.current === value) return;
            announced.current = value;
            pollNow.current();
        }
        async function follow() {
            if (stopped || following || away()) return;
            following = true;
            started = [...started, performance.now()].slice(-WATCH_BURST);
            try {
                let notice = await watch!.watchMessages(liveKey!, channel.id);
                while (!stopped && notice !== "closed") {
                    if (notice === "refresh") {
                        announced.current = true;
                        pollNow.current();
                    } else if (notice === "offline") set(false);
                    notice = await watch!.nextMessages(liveKey!, channel.id);
                }
            } catch {
                // Polling goes on without the native bridge.
            }
            following = false;
            if (stopped) return;
            set(false);
            if (left) {
                left = false;
                shown();
            }
        }
        void follow();
        if (alerts) document.addEventListener("visibilitychange", shown);
        return () => {
            stopped = true;
            clearTimeout(again);
            if (alerts) document.removeEventListener("visibilitychange", shown);
            set(false);
            watch.unwatchMessages(liveKey, channel.id).catch(() => {});
        };
    }, [liveKey, channel.id, session, memberMessageActions?.version, !!alerts]);

    // A role change can add or remove the controls without any new message.
    useEffect(() => {
        if (!messageRefresh || !memberMessageActions) return;
        messageRefresh.current = () => {
            setAddRefused(false);
            // What the host said last stays until it answers, as for the other rights. Without
            // that, every change of a role or channel would take Pin Message away for a moment.
            pollNow.current();
        };
        return () => { messageRefresh.current = () => {}; };
    }, [messageRefresh, memberMessageActions?.version]);

    const before = channel.discordId && messages?.[0]?.discordId;
    const frontier = pageCursor.current;
    const memberEnd = frontier === null && expanded.current && older === "end";
    const loadOlder = messages && (
        memberMode.current
            ? (typeof frontier === "string" || memberEnd)
            : before && (messages.length >= 50 || expanded.current)
    ) ? (capture: () => void) =>
        // A poll that changes no message stores a new cursor without a render, so read it now.
            requestOlder.current(memberMode.current ? pageCursor.current ?? undefined : before, capture) : undefined;

    // Reuse the current poll queue and live subscription for reconciliation.
    function refresh() {
        pollNow.current();
    }
    function append(saved: Message) {
        // The member cursor resumes below the first row of the last page.
        // Dropping that row here would leave a gap after loading more.
        const keepOlder = expanded.current || memberMode.current;
        setMessages((old = []) => old.some(m => m.id === saved.id) ? old : [...old, saved].slice(keepOlder ? 0 : -50));
    }
    function send({ text: shown, reply, failedNonce, attachments, picked, quiet, stickers }: Draft, nonce: string) {
        const wire = mentionWire(shown, picked), text = stickers && !wire.trim() ? "" : wire;
        // Nobody mentions themselves with a reply.
        const mention: [boolean?] = memberMentions && reply ? [!quiet && reply.authorId !== session?.memberId] : [];
        const more: [boolean?, string[]?] = stickers ? [mention[0], stickers.map(({ id }) => id)] : mention;
        const plain: [undefined?, boolean?, string[]?] = more.length ? [undefined, ...more] : [];
        return sync.write(
            async () => {
                let saved: Message;
                if (attachments?.length) {
                    const api = attachmentApi;
                    if (!api || !session || !attachmentReceipts) throw new Error("Member visit required");
                    const files = await uploadDraftAttachments(attachments, attachmentReceipts, () => viewOpen.current, async ({ file, nonce: uploadNonce }, check) => {
                        const data = await readAttachmentFile(file);
                        check();
                        const uploaded = unlessLimited(await api.attachmentUpload(address, origin, id, channel.id, {
                            data, nonce: uploadNonce, filename: uploadName(file.name), contentType: file.type || "application/octet-stream"
                        }, session.visit), true);
                        return uploaded.id;
                    });
                    saved = unlessLimited(await api.send(address, origin, id, channel.id, text.trim() ? text : "", nonce,
                        reply?.id, undefined, session.visit, files, ...more));
                } else {
                    saved = unlessLimited(await Native.send(address, origin, id, channel.id, text, nonce, reply?.id, reply?.discordId, session?.visit, ...plain));
                }
                if (session && saved.authorId !== session.memberId) {
                    session.disconnect();
                    throw new Error("Unexpected sender");
                }
                return saved;
            },
            append,
            refresh, !!failedNonce
        ).catch(error => {
            session?.check();
            // The host refused this post, so the directory's permissions are out of
            // date. Read them now instead of offering Retry until the next poll.
            if (session && refusedByHost(error) || stickers && stickerRefused(error)) refreshDirectory.current();
            throw error;
        });
    }
    // The same action tried again after a lost answer keeps its nonce, so the
    // host can tell that it is the same one. An edit of a newer version is another.
    const attempts = useRef(new Map<string, string>());
    async function attempt<T>(action: [kind: string, message: string, ...what: unknown[]], run: (nonce: string) => Promise<T>) {
        const key = JSON.stringify(action);
        const nonce = attempts.current.get(key) ?? crypto.randomUUID();
        attempts.current.set(key, nonce);
        try {
            const result = await run(nonce);
            // The message has moved on. An older unanswered edit that is made again
            // is a new one, and with its old nonce the host would not apply it.
            for (const other of attempts.current.keys()) {
                const [kind, message] = JSON.parse(other);
                if (kind === action[0] && message === action[1]) attempts.current.delete(other);
            }
            return result;
        } catch (error) {
            if (error instanceof AutoModBlock) attempts.current.delete(key);
            session?.check();
            throw error;
        }
    }
    // Until the editor closes, the loaded range only grows, as after loading older
    // messages. The host still says which of its messages were edited or deleted.
    function holdRows() {
        openEdits.current++;
        return () => { openEdits.current--; };
    }
    function edit(message: Message, content: string) {
        return sync.write(
            () => session ? attempt(["edit", message.id, content, message.editedAt], async nonce =>
                unlessLimited(await Native.edit(address, origin, id, channel.id, message.id, content, undefined, session.visit, nonce)))
                : Native.edit(address, origin, id, channel.id, message.id, content, message.discordId).then(result => unlessLimited(result)),
            saved => setMessages(old => old?.map(m => m.id === saved.id ? { ...saved, discordId: m.discordId, ...m.pinned && { pinned: m.pinned }, ...m.reactions && { reactions: m.reactions }, ...m.mentions && { mentions: m.mentions }, ...m.thread && { thread: m.thread }, ...keptCards(m.embeds, saved.content) } : m)),
            refresh
        );
    }
    async function react(message: Message, emoji: string, reacted: boolean) {
        const wish = wishes.make(message.id, emoji, reacted);
        if (!wish) return;
        try {
            await sync.write(
                () => grant(wish, async reacted => unlessLimited(await Native.react(address, origin, id, channel.id, message.id, emoji, reacted, session?.visit))),
                reactions => {
                    wishes.drop(wish);
                    setMessages(old => old?.map(m => m.id === message.id ? withReactions(m, reactions) : m));
                },
                refresh
            );
        } catch (error) {
            wishes.drop(wish);
            if (!viewOpen.current) return;
            session?.check();
            if (refusedByHost(error) && wish.reacted) {
                if (!loaded.current?.find(m => m.id === message.id)?.reactions?.some(entry => sameEmoji(entry.emoji, emoji))) setAddRefused(true);
                refreshDirectory.current();
            }
            // The host may have it all the same. A read that is under way is followed by another.
            refresh();
            throw error;
        }
    }
    const changeOf = (message: string) => touched.messages[message] ?? touched.any;
    async function reactors(message: Message, emoji: string, after?: string) {
        try {
            return unlessLimited(await Native.reactors(address, origin, id, channel.id, message.id, emoji, after, session?.visit));
        } catch (error) {
            session?.check();
            // The message or the channel may be gone.
            refresh();
            throw error;
        }
    }
    async function removeReactions(message: Message, emoji?: string, member?: string) {
        try {
            // Once the reactions or the channel have changed after a failed try, this is
            // a new request. Somebody may have reacted again, which can look the same,
            // and with the old nonce the host would leave that reaction there.
            await sync.write(
                () => attempt(["reactions", message.id, emoji, member, message.reactions, lastChange.current], async nonce =>
                    unlessLimited(await Native.removeReactions(address, origin, id, channel.id, message.id, nonce, emoji, member, session?.visit))),
                reactions => setMessages(old => old?.map(m => m.id === message.id ? withReactions(m, reactions) : m)),
                refresh
            );
        } catch (error) {
            if (viewOpen.current) {
                if (refusedByHost(error)) refreshDirectory.current();
                refresh();
            }
            throw error;
        }
    }
    // Nothing is shown before the host has it. After an unclear answer the next page tells.
    async function changePoll<T>(run: (api: NonNullable<typeof pollApi>, visit: string) => Promise<T>, apply: (saved: T) => void, again?: boolean) {
        try {
            await sync.write(async () => {
                if (!session || !pollApi) throw new Error("Member visit required");
                return run(pollApi, session.visit);
            }, apply, refresh, again);
        } catch (error) {
            if (viewOpen.current) {
                session?.check();
                if (refusedByHost(error)) refreshDirectory.current();
                refresh();
            }
            throw error;
        }
    }
    const showPoll = (message: Message) => (poll: Poll) => setMessages(old => old?.map(m => m.id === message.id ? { ...m, poll } : m));
    function vote(message: Message, answers: number[]) {
        return changePoll(async (api, visit) => {
            const poll = unlessLimited(await api.pollVote(address, origin, id, channel.id, visit, message.id, answers));
            if (poll === "closed") throw new PollClosed("Poll closed");
            return poll;
        }, showPoll(message));
    }
    function endPoll(message: Message) {
        return changePoll(async (api, visit) => unlessLimited(await api.pollEnd(address, origin, id, channel.id, visit, message.id)), showPoll(message));
    }
    // With the nonce of an attempt without an answer, the host posts the same poll only once.
    function createPoll(asked: NewPoll, nonce: string, again: boolean) {
        return changePoll(async (api, visit) => {
            const saved = unlessLimited(await api.pollCreate(address, origin, id, channel.id, visit, asked, nonce));
            if (saved === "posted") throw new PollPosted("Poll posted before");
            return saved;
        }, append, again);
    }
    async function remove(message: Message) {
        const confirmDeleted = beginDelete(channel.id, message.id);
        await sync.write(
            () => session ? attempt(["remove", message.id], nonce =>
                Native.remove(address, origin, id, channel.id, message.id, undefined, session.visit, nonce))
                : Native.remove(address, origin, id, channel.id, message.id, message.discordId),
            deleted => setMessages(old => old?.filter(m => m.id !== deleted.id).map(m =>
                m.replyTo === deleted.id ? { ...m, parentDeleted: true } : m)),
            refresh
        );
        // A faster history poll can suppress the page update, not the verified deletion.
        confirmDeleted();
    }
    return {
        messages: shown, offline, refresh, addRefused, older, loadOlder, holdRows, authors: pageAuthors, canManage, pinState, canPoll, changeOf, reactors,
        send: guardHistoryWrite(viewOpen, send),
        edit: guardHistoryWrite(viewOpen, edit),
        react: guardHistoryWrite(viewOpen, react),
        removeReactions: guardHistoryWrite(viewOpen, removeReactions),
        vote: guardHistoryWrite(viewOpen, vote),
        endPoll: guardHistoryWrite(viewOpen, endPoll),
        createPoll: guardHistoryWrite(viewOpen, createPoll),
        remove: guardHistoryWrite(viewOpen, remove)
    };
}
