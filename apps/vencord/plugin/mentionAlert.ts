// Which messages alert this member, and what the host's own pages say about
// their unread mentions. A notice only names a channel. The page, which the host
// gives to whoever may read the channel now, decides about everything else.
import type { Message } from "./chat";
import { messageNumber } from "./membershipReadState";
import { mentionsReader, type Names } from "./mentions";

interface AlertHost {
    // The newest page, or undefined if the member may not read it.
    read: (channel: string) => Promise<readonly Message[] | undefined>;
    // Undefined if the member does not see the channel any more.
    room: (channel: string) => { names: Names; muted: boolean; } | undefined;
    // Whether the channel is open, and whether the member has it in front of them.
    open: (channel: string) => boolean;
    attended: (channel: string) => boolean;
    hidden: () => boolean;
    // Whether Discord would show or sound an alert now.
    allowed: () => boolean;
    isRead: (channel: string, number: bigint) => boolean;
    counted: (channel: string, newest: string, mentions: bigint[]) => void;
    show: (channel: string, message: Message) => void;
}

// One message can reach everybody at the same moment, and a member can write one
// a second. So each client waits a random time, reads one page at a time, and
// leaves a channel alone for a while after it. Notices that come meanwhile add up.
const SPREAD_MS = 3000;
const PAUSE_MS = 5000;
// After a long sleep, a page can hold many mentions at once.
const MAX_ALERTS = 5;
// A notice comes at most this long after its message.
const NOTICE_MS = 5000;
// How often a page is asked for before its notices are given up.
const MAX_TRIES = 3;

// The mentions are among the messages after `from`, up to `to`.
type Notice = { from: bigint; to: bigint; count: number; tries: number; };

export function createMentionAlerts(host: AlertHost, clock = () => performance.now()) {
    // The newest message of each channel that has had its chance to alert.
    const done = new Map<string, bigint>();
    // The newest message that a notice has named, with mentions or without.
    const noticed = new Map<string, bigint>();
    // The newest message in the directory, and the one before it. The notice of
    // the newest may still be on its way.
    const known = new Map<string, { older: bigint; newest: bigint; since: number; }>();
    const waiting = new Map<string, Notice & { due: number; }>();
    const rested = new Map<string, number>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let stopped = false;

    // An older mention may still be unread. It is no news, also when the
    // announced message is deleted before the page comes. A notice goes on where
    // the last one ended. A page may have shown more since then, but the notice
    // of that is this one. Only the first notice of a connection needs the directory.
    function start(channel: string, to: bigint) {
        const last = noticed.get(channel);
        if (last !== undefined) return last;
        const first = known.get(channel);
        const before = first && (clock() - first.since < NOTICE_MS ? first.older : first.newest);
        return before !== undefined && before < to ? before : to - 1n;
    }

    // Without a notice, this is a page of the open channel.
    function look(channel: string, page: readonly Message[], notice?: Notice) {
        const room = host.room(channel), last = page.at(-1), newest = messageNumber(last?.id);
        if (stopped || !room || !last || newest === undefined) return;
        const seen = done.get(channel), to = notice?.to ?? newest;
        if (seen === undefined || to > seen) done.set(channel, to);
        if (host.attended(channel)) return;
        // The page doesn't say whether an edit added the mention. The host neither
        // counts nor announces those, so an edited message is left out.
        const mentions = page.flatMap(message => {
            const number = messageNumber(message.id);
            return number !== undefined && message.editedAt === undefined && message.authorId !== room.names.self?.id &&
                mentionsReader(message.mentions, room.names) && !host.isRead(channel, number) ? [{ message, number }] : [];
        });
        if (mentions.length) host.counted(channel, last.id, mentions.map(({ number }) => number));
        // What was there when the channel was opened is not news.
        const from = notice && (seen === undefined || notice.from > seen) ? notice.from : seen;
        if (room.muted || from === undefined) return;
        const fresh = mentions.filter(({ number }) => number > from && number <= to);
        for (const { message } of fresh.slice(-Math.min(notice?.count ?? MAX_ALERTS, MAX_ALERTS))) host.show(channel, message);
    }

    // The view of an open channel reads by itself, but not while it is hidden.
    function worthReading(channel: string, to: bigint) {
        const room = host.room(channel), hidden = host.hidden();
        return !!room && !room.muted && !host.isRead(channel, to) && (hidden ? host.allowed() : !host.open(channel));
    }

    async function read() {
        timer = undefined;
        const [next] = [...waiting].sort(([, a], [, b]) => a.due - b.due);
        if (!next || stopped) return;
        const [channel, notice] = next;
        waiting.delete(channel);
        if (worthReading(channel, notice.to)) {
            reading = true;
            const page = await host.read(channel).catch(() => "failed" as const);
            reading = false;
            const due = clock() + PAUSE_MS * (1 + Math.random());
            rested.set(channel, due);
            const more = waiting.get(channel);
            if (more) more.due = Math.max(more.due, due);
            if (page !== "failed") {
                if (page) look(channel, page, notice);
            } else if (notice.tries + 1 < MAX_TRIES) waiting.set(channel, {
                from: notice.from, to: more?.to ?? notice.to, count: notice.count + (more?.count ?? 0), tries: notice.tries + 1, due
            });
        }
        schedule();
    }

    function schedule() {
        if (stopped || reading || !waiting.size) return;
        clearTimeout(timer);
        const due = Math.min(...Array.from(waiting.values(), notice => notice.due));
        timer = setTimeout(() => { void read(); }, Math.max(due - clock(), 0));
    }

    return {
        // The newest message of a channel in the directory.
        known(channel: string, message: string | undefined) {
            const number = messageNumber(message) ?? 0n, last = known.get(channel);
            if (!last) known.set(channel, { older: number, newest: number, since: clock() });
            else if (number > last.newest) {
                const older = clock() - last.since < NOTICE_MS ? last.older : last.newest;
                known.set(channel, { older, newest: number, since: clock() });
            }
        },
        // The host announced `count` mentions in new messages up to this one.
        announced(channel: string, message: string, count = 0) {
            const to = messageNumber(message), old = waiting.get(channel);
            if (to === undefined || to <= (noticed.get(channel) ?? 0n) || old && to <= old.to) return;
            const from = old?.from ?? start(channel, to);
            noticed.set(channel, to);
            if (!count || to <= (done.get(channel) ?? 0n) || !worthReading(channel, to)) return;
            waiting.set(channel, {
                from, to, count: count + (old?.count ?? 0), tries: old?.tries ?? 0,
                due: old?.due ?? Math.max(clock() + Math.random() * SPREAD_MS, rested.get(channel) ?? 0)
            });
            schedule();
        },
        // The connection was lost, and with it perhaps some notices.
        interrupted: () => noticed.clear(),
        page: (channel: string, page: readonly Message[]) => look(channel, page),
        stop() {
            stopped = true;
            clearTimeout(timer);
        }
    };
}
