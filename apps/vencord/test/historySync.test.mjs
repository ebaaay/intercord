import assert from "node:assert/strict";
import test from "node:test";
import { createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, mergeHistoryPages, refreshHistory } from "../plugin/historySync.ts";

test("merging history pages deduplicates overlapping rows and keeps older rows first", () => {
    const older = [{ id: "1", discordId: "1" }, { id: "2", discordId: "2" }];
    const recent = [{ id: "2", discordId: "2", edited: true }, { id: "3", discordId: "3" }];
    assert.deepEqual(mergeHistoryPages(older, recent), [older[0], recent[0], recent[1]]);
});

test("a deleted parent in a refreshed page is removed from older history and marks retained replies", () => {
    const parent = { id: "parent", discordId: "1" };
    const oldReply = { id: "old-reply", discordId: "2", replyTo: parent.id };
    const current = { id: "current", discordId: "3", replyTo: parent.id, parentDeleted: true };
    assert.deepEqual(mergeHistoryPages([parent, oldReply], [current]), [
        { ...oldReply, parentDeleted: true }, current
    ]);
});

test("refreshHistory applies deleted-parent reconciliation to a full refreshed page", () => {
    const parent = { id: "parent", discordId: "1" };
    const oldReply = { id: "old-reply", discordId: "2", replyTo: parent.id };
    const second = { ...oldReply, id: "second", discordId: "3" };
    const page = [
        ...Array.from({ length: 49 }, (_, index) => ({ id: "page-" + index, discordId: String(51 + index) })),
        { id: "current", discordId: "100", replyTo: parent.id, parentDeleted: true }
    ];
    assert.deepEqual(refreshHistory([parent, oldReply, second, ...page.slice(0, 49)], page, true), [
        { ...oldReply, parentDeleted: true }, { ...second, parentDeleted: true }, ...page
    ]);
});

test("expanded history preserves only rows below the refreshed range and respects deletions", () => {
    const rows = Array.from({ length: 52 }, (_, i) => ({ id: "m" + i, discordId: String(9007199254740993n + BigInt(i)) }));
    const page = rows.slice(1).filter(m => m.id !== "m20");
    const next = refreshHistory(rows, page, true);
    assert.deepEqual(next, [rows[0], ...page]);
    assert.equal(refreshHistory(next, page.map(m => ({ ...m })), true), next);
    assert.equal(refreshHistory(rows, page, false), page);
    assert.deepEqual(refreshHistory(rows, page.slice(1), true), page.slice(1));
    assert.deepEqual(refreshHistory(rows, [], true), []);
});

test("a retained confirmation cannot start a write after its view closes", async () => {
    const view = { current: true };
    const pending = Promise.withResolvers();
    const started = [];
    const remove = id => {
        started.push(id);
        return id === "first" ? pending.promise : Promise.resolve();
    };
    const old = guardHistoryWrite(view, remove);
    const first = old("first");
    view.current = false;
    await assert.rejects(old("late"), /Channel view is closed/);
    const fresh = guardHistoryWrite({ current: true }, remove);
    await fresh("new");
    await assert.rejects(old("again"), /Channel view is closed/);
    pending.resolve();
    await first;
    assert.deepEqual(started, ["first", "new"]);
});

test("a nonce replay outside the latest 50 refreshes history without appending or regressing the tail", async () => {
    const sync = createHistorySync();
    const page = Array.from({ length: 50 }, (_, i) => ({ id: "m" + (i + 3) }));
    let current = [...page];
    let polls = 0;
    const append = message => { current = [...current, message].slice(-50); };
    const refresh = () => { polls++; }; // Leave the authoritative read in flight.
    await sync.write(async () => ({ id: "m1" }), append, refresh, true);
    assert.equal(polls, 1);
    assert.deepEqual(current, page);
    assert.equal(current.at(-1).id, "m52");

    await sync.write(async () => ({ id: "m53" }), append, refresh);
    assert.equal(polls, 1);
    assert.deepEqual(current, [...page.slice(1), { id: "m53" }]);
});

test("late create and edit acknowledgements never overwrite a newer live page", async () => {
    const first = { id: "m1", content: "First" };
    const second = { ...first, content: "Second" };
    for (const latest of [[], [second]]) {
        const sync = createHistorySync();
        let page = [];
        let polls = 0;
        const ack = Promise.withResolvers();
        const write = sync.write(() => ack.promise, row => { page = [row]; }, () => { polls++; });
        for (const next of [[first], latest]) {
            const accept = sync.beginRead();
            assert.equal(accept(), true);
            page = next;
        }
        ack.resolve(first);
        await write;
        assert.equal(page, latest);
        assert.equal(polls, 1);
    }
});

test("a newer poll supersedes a prepend in either completion order", () => {
    for (const pollFirst of [true, false]) {
        const sync = createHistorySync();
        const prepend = sync.beginPrepend();
        const poll = sync.beginRead();
        if (pollFirst) assert.equal(poll(), true);
        assert.equal(prepend(), false);
        if (!pollFirst) assert.equal(poll(), true);
        assert.equal(sync.beginPrepend()(), true);
    }
});

test("prepends never invalidate a pending write or poll and yield to committed changes", async () => {
    const sync = createHistorySync();
    const poll = sync.beginRead();
    const prepend = sync.beginPrepend();
    assert.equal(prepend(), true);
    assert.equal(poll(), true);
    assert.equal(prepend(), false);
    const pending = Promise.withResolvers();
    const write = sync.write(() => pending.promise, () => {}, assert.fail);
    const older = sync.beginPrepend();
    assert.equal(older(), true);
    pending.resolve();
    await write;
    assert.equal(older(), false);
});

test("a fast acknowledgement wins over a history read that started before it", async () => {
    const sync = createHistorySync();
    const accept = sync.beginRead();
    const applied = [];
    await sync.write(async () => "new", saved => applied.push(saved), assert.fail);
    assert.deepEqual(applied, ["new"]);
    assert.equal(accept(), false);
    assert.equal(sync.beginRead()(), true);
});

test("concurrent writes reconcile out-of-order responses; failures do not invalidate a pending read", async () => {
    const sync = createHistorySync();
    const first = Promise.withResolvers();
    const events = [];
    const apply = row => events.push(row);
    const refresh = () => events.push("refresh");
    const late = sync.write(() => first.promise, apply, refresh);
    await sync.write(async () => "second", apply, refresh);
    first.resolve("first");
    await late;
    assert.deepEqual(events, ["second", "refresh"]);

    const accept = sync.beginRead();
    await assert.rejects(sync.write(async () => { throw new Error("offline"); }, apply, refresh), /offline/);
    assert.equal(accept(), true);
    assert.deepEqual(events, ["second", "refresh"]);
});

const memberRow = (sequence, extra = {}) => ({
    id: "msg-" + sequence, authorId: "author", content: "message " + sequence,
    createdAt: "2026-01-01T00:00:00.000Z", ...extra
});

test("member history merges chronological sequence pages with gaps, overlap and edits", () => {
    const older = [memberRow(1), memberRow(3), memberRow(4), memberRow(6)];
    const later = [memberRow(4, { content: "edited" }), memberRow(6), memberRow(9)];
    const merged = mergeHistoryPages(older, later);
    assert.deepEqual(merged, [memberRow(1), memberRow(3), later[0], later[1], later[2]]);
    assert.ok(merged.every(message => message.discordId === undefined));
});

test("refreshHistory merges expanded member pages and preserves gaps and deletions", () => {
    const old = [memberRow(1), memberRow(2), memberRow(5), memberRow(9)];
    const page = [memberRow(5, { content: "edited" }), memberRow(9)];
    const expanded = refreshHistory(old, page, true);
    assert.deepEqual(expanded, [memberRow(1), memberRow(2), page[0], page[1]]);
    assert.equal(refreshHistory(expanded, page.map(row => ({ ...row })), true), expanded);
    assert.deepEqual(refreshHistory(old, page, false), page);
    assert.deepEqual(refreshHistory(old, [], true), []);
});

test("member history refresh detects a gap beyond the cached newest sequence", () => {
    const old = Array.from({ length: 100 }, (_, index) => memberRow(index + 1));
    const skipped = Array.from({ length: 50 }, (_, index) => memberRow(111 + index));
    assert.equal(memberHistoryRefreshHasGap(old, Array.from({ length: 50 }, (_, index) => memberRow(101 + index))), false);
    assert.equal(memberHistoryRefreshHasGap(old, [memberRow(100), memberRow(101)]), false);
    assert.equal(memberHistoryRefreshHasGap(old, skipped), true);
    assert.equal(memberHistoryRefreshHasGap([], skipped), false);
    assert.equal(memberHistoryRefreshHasGap(old, []), false);
    const legacy = old.map(row => ({ ...row, discordId: row.id.replace("msg-", "") }));
    assert.equal(memberHistoryRefreshHasGap(legacy, skipped), false);
});

test("refreshHistory resets to a gapped member page instead of hiding the missed range", () => {
    const old = Array.from({ length: 100 }, (_, index) => memberRow(index + 1));
    const skipped = Array.from({ length: 50 }, (_, index) => memberRow(111 + index));
    assert.deepEqual(refreshHistory(old, skipped, true), skipped);
    assert.deepEqual(refreshHistory(old, skipped, false), skipped);
    // Exactly one page of new messages starts at the first missing sequence and
    // still merges, preserving every cached row below the refreshed range.
    const contiguous = Array.from({ length: 50 }, (_, index) => memberRow(101 + index));
    assert.deepEqual(refreshHistory(old, contiguous, true), [...old, ...contiguous]);
});

test("a pin change alone replaces the loaded row", () => {
    const row = { id: "msg-1", authorId: "m_fixture", content: "a pin", createdAt: "2026-12-01T12:00:00.000Z" };
    const pinned = { ...row, pinned: true };
    assert.deepEqual(refreshHistory([row], [pinned], false), [pinned]);
    assert.deepEqual(refreshHistory([pinned], [row], false), [row]);
});
