import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import { api as Native, attachmentApi, live } from "./api";
import type { Message } from "./chat";
import { readAttachmentFile, uploadName } from "./attachment";
import { uploadDraftAttachments, type Draft } from "./draft";
import { createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, mergeHistoryPages, refreshHistory } from "./historySync";
import { unlessLimited } from "./rateLimit";
import type { Room } from "./room";
import { refreshWhenShown } from "./shownRefresh";

export function useHistory({ address, server: { origin, id, liveDelivery, members }, session, channel, revoked, refreshDirectory,
    attachmentReceipts, beginDelete }: Room) {
    const [messages, setMessages] = useState<Message[]>();
    const [offline, setOffline] = useState(false);
    const [older, setOlder] = useState<"idle" | "loading" | "failed" | "restarted" | "end">("idle");
    const [pageAuthors, setPageAuthors] = useState<string[]>([]);
    const requestOlder = useRef<(cursor: string | undefined, capture: () => void) => void>(() => {});
    const sync = useMemo(createHistorySync, []);
    const expanded = useRef(false);
    const viewOpen = useRef(false);
    const pollNow = useRef<() => void>(() => {});
    const memberMode = useRef(false);
    const pageCursor = useRef<string | null | undefined>(undefined);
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
        let streaming = !session && !!live && !!liveDelivery;
        const key = crypto.randomUUID();
        function revoke() {
            viewOpen.current = false;
            stopped = true;
            clearTimeout(timer);
            sync.invalidate();
            setMessages(undefined);
            setOffline(true);
            if (streaming) live?.unwatch(key).catch(() => {});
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
                const result = await Native.history(address, origin, id, channel.id, session?.visit);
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
                let resetMemberHistory = false;
                if (!Array.isArray(result)) {
                    memberMode.current = true;
                    rememberAuthors(result.authors);
                    // A complete page, or a refreshed page beyond the cached sequence
                    // frontier, cannot be merged without hiding an unrecoverable gap.
                    // Reset to the refreshed page and keep its cursor usable.
                    resetMemberHistory = result.nextCursor === null ||
                        memberHistoryRefreshHasGap(loaded.current ?? [], page);
                    if (!expanded.current || resetMemberHistory) {
                        pageCursor.current = result.nextCursor;
                        if (expanded.current) setOlder(result.nextCursor === null ? "end" : "idle");
                    }
                }
                // The server returns a complete recent page, including edits and deletions.
                const keepOlder = expanded.current && !resetMemberHistory &&
                    (Array.isArray(result) || result.nextCursor !== null);
                setMessages(old => refreshHistory(old, page, keepOlder));
                setOffline(false);
                success = true;
            } catch {
                if (!stopped) {
                    session?.check();
                    setOffline(true);
                }
            } finally {
                busy = false;
                if (!stopped && (queued || !streaming || !success)) timer = setTimeout(poll, queued ? 50 : 4000);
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
                const result = await Native.history(address, origin, id, channel.id, session?.visit, cursor);
                if (stopped || !viewOpen.current) return;
                if (result === "revoked") return revoke();
                if (result === "expired") {
                    // A newer read may already have replaced this place.
                    if (pageCursor.current !== cursor) return failOlder();
                    // It is lost, so go on from the newest page.
                    expanded.current = false;
                    setOlder("restarted");
                    poll();
                    return;
                }
                const page = Array.isArray(result) ? result : result.messages;
                if (session && Array.isArray(result) && page.some(m => !people.current.some(person => person.id === m.authorId))) {
                    refreshDirectory.current();
                    failOlder();
                    return;
                }
                if (!accept()) {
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
        const stopShown = refreshWhenShown(poll, () => missed);
        return () => {
            stopped = true;
            sync.invalidate();
            pollNow.current = () => {};
            if (streaming) live?.unwatch(key).catch(() => {});
            clearTimeout(timer);
            stopShown();
        };
    }, [address, origin, id, channel.id, sync, liveDelivery?.version, refreshDirectory, session]);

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
    function send({ text, reply, failedNonce, attachments }: Draft, nonce: string) {
        return sync.write(
            async () => {
                let saved: Message;
                if (attachments?.length) {
                    const api = attachmentApi;
                    if (!api || !session || !attachmentReceipts) throw new Error("Member visit required");
                    const files = await uploadDraftAttachments(attachments, attachmentReceipts, () => viewOpen.current, async ({ file, nonce: uploadNonce }) => {
                        const data = await readAttachmentFile(file);
                        if (!viewOpen.current) throw new Error("Channel view is closed");
                        const uploaded = unlessLimited(await api.attachmentUpload(address, origin, id, channel.id, {
                            data, nonce: uploadNonce, filename: uploadName(file.name), contentType: file.type || "application/octet-stream"
                        }, session.visit), true);
                        return uploaded.id;
                    });
                    if (!viewOpen.current) throw new Error("Channel view is closed");
                    saved = unlessLimited(await api.send(address, origin, id, channel.id, text.trim() ? text : "", nonce,
                        undefined, undefined, session.visit, files));
                } else {
                    saved = unlessLimited(await Native.send(address, origin, id, channel.id, text, nonce, reply?.id, reply?.discordId, session?.visit));
                }
                if (session && saved.authorId !== session.memberId) {
                    session.disconnect();
                    throw new Error("Unexpected sender");
                }
                return saved;
            },
            saved => {
                // The member cursor resumes below the first row of the last page.
                // Dropping that row here would leave a gap after loading more.
                const keepOlder = expanded.current || memberMode.current;
                setMessages((old = []) => old.some(m => m.id === saved.id) ? old : [...old, saved].slice(keepOlder ? 0 : -50));
            },
            refresh, !!failedNonce
        ).catch(error => {
            session?.check();
            // The host refused this post, so the directory's permissions are out of
            // date. Read them now instead of offering Retry until the next poll.
            // Only the message of an error survives desktop IPC.
            if (session && error instanceof Error && /\bUnexpected HTTP status 403\b/.test(error.message)) refreshDirectory.current();
            throw error;
        });
    }
    function edit(message: Message, content: string) {
        return sync.write(
            () => Native.edit(address, origin, id, channel.id, message.id, content, message.discordId, session?.visit),
            saved => setMessages(old => old?.map(m => m.id === saved.id ? { ...saved, discordId: m.discordId } : m)),
            refresh
        );
    }
    async function remove(message: Message) {
        const confirmDeleted = beginDelete(channel.id, message.id);
        await sync.write(
            () => Native.remove(address, origin, id, channel.id, message.id, message.discordId, session?.visit),
            deleted => setMessages(old => old?.filter(m => m.id !== deleted.id).map(m =>
                m.replyTo === deleted.id ? { ...m, parentDeleted: true } : m)),
            refresh
        );
        // A faster history poll can suppress the page update, not the verified deletion.
        confirmDeleted();
    }
    return {
        messages, offline, refresh, older, loadOlder, authors: pageAuthors,
        send: guardHistoryWrite(viewOpen, send),
        edit: guardHistoryWrite(viewOpen, edit),
        remove: guardHistoryWrite(viewOpen, remove)
    };
}
