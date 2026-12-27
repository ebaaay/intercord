import assert from "node:assert/strict";
import test from "node:test";

import { createRetry, createSpread } from "../plugin/liveSpread.ts";
import { createRuntime } from "./componentRuntime.mjs";

test("a read waits one to two seconds, and answers every notice until then", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const random = t.mock.method(Math, "random", () => 0);
    const spread = createSpread();
    let reads = 0;
    for (const [value, wait] of [[0, 1000], [0.5, 1500], [0.999, 1999]]) {
        random.mock.mockImplementation(() => value);
        reads = 0;
        for (let n = 0; n < 20; n++) spread.run(() => reads++);
        t.mock.timers.tick(wait - 1);
        assert.equal(reads, 0);
        t.mock.timers.tick(1);
        assert.equal(reads, 1);
        t.mock.timers.tick(5000);
        assert.equal(reads, 1);
    }
    spread.run(() => reads++);
    spread.stop();
    t.mock.timers.tick(5000);
    assert.equal(reads, 1, "nothing is read after the view has closed");
});

test("a larger community waits longer, up to half a minute", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    for (const [members, longest] of [[2, 2000], [40, 2000], [256, 7400], [5000, 31_000]]) {
        let reads = 0;
        createSpread().run(() => reads++, members);
        t.mock.timers.tick(longest - 1);
        assert.equal(reads, 0, members + " members");
        t.mock.timers.tick(1);
        assert.equal(reads, 1, members + " members");
    }
});

test("a failed read is repeated three times, each after a longer wait", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const random = t.mock.method(Math, "random", () => 0);
    const retry = createRetry();
    let reads = 0;
    const waits = expected => {
        for (const wait of expected) {
            const before = reads;
            retry.again(() => reads++);
            t.mock.timers.tick(wait - 1);
            assert.equal(reads, before);
            t.mock.timers.tick(1);
            assert.equal(reads, before + 1);
        }
    };
    waits([3000, 6000, 12_000]);
    retry.again(() => reads++);
    t.mock.timers.tick(100_000);
    assert.equal(reads, 3, "then the regular read has to do");
    retry.done();
    random.mock.mockImplementation(() => 1);
    waits([6000, 12_000, 24_000]);
    retry.done();
    retry.again(() => reads++);
    retry.done();
    t.mock.timers.tick(100_000);
    assert.equal(reads, 6);
});

test("an open community waits after a live notice, repeats a failed read and lists its categories", async () => {
    const notices = [], waiting = [], reads = { directory: 0, ownership: 0 };
    const notice = () => new Promise(resolve => notices.push(resolve));
    const alice = "m_" + "A".repeat(43), origin = "https://intercord.test";
    let stopped = 0, shown, members, retry, listed;
    let busy = false;
    const categories = [{ id: "empty", name: "Empty" }];
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        createSpread: () => ({
            run(read, count) {
                waiting.push(read);
                members = count;
            },
            stop: () => stopped++
        }),
        createRetry: () => ({ again: read => { retry = read; }, done() {} }),
        refreshWhenShown(refresh) {
            shown = refresh;
            return () => {};
        },
        api: {
            community: async () => {
                reads.directory++;
                if (busy) throw new Error("busy");
                return {
                    id: "retro", origin, name: "Retro Games", domain: "intercord.test", memberId: alice, ownerId: alice,
                    membership: { version: 1, direct: true }, categories,
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }]
                };
            },
            history: async () => []
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: () => null,
        GuildSidebar: ({ list }) => list ?? null,
        GuildChannels({ categories: given }) {
            listed = given;
            return null;
        }
    });
    ui.render(Session, { reads: new Map(), address: origin, accountId: "101", sidebar: {}, session: {
        visit: "visit", memberId: alice, id: "retro", origin, domain: "intercord.test", check() {}, renamed() {}, disconnect: assert.fail,
        async ownership() {
            reads.ownership++;
            return { owner: alice, revision: 0, targets: [] };
        }
    } });
    await ui.settle();
    const start = { ...reads };
    assert.deepEqual(listed, categories);
    assert.equal(waiting.length, 0, "opening the community does not wait");
    notices.pop()("idle");
    await ui.settle();
    assert.equal(waiting.length, 0);
    notices.pop()("refresh");
    await ui.settle();
    assert.deepEqual(reads, start);
    assert.equal(waiting.length, 1);
    // A window that is shown again has a wait of its own, and never this one too.
    shown();
    await ui.settle();
    assert.equal(waiting.length, 1);
    assert.equal(reads.directory, ++start.directory);
    waiting[0]();
    await ui.settle();
    assert.deepEqual(reads, { directory: start.directory + 1, ownership: start.ownership + 1 });
    assert.equal(members, 1);
    // An answer that failed is asked for again.
    busy = true;
    waiting[0]();
    await ui.settle();
    busy = false;
    const before = reads.directory;
    retry();
    await ui.settle();
    assert.equal(reads.directory, before + 1);
    ui.render(() => null, {});
    assert.equal(stopped, 1);
});
