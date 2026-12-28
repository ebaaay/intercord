import assert from "node:assert/strict";
import test from "node:test";

import { createSpread } from "../plugin/liveSpread.ts";
import { createDirectoryTimer } from "../plugin/directoryTimer.ts";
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

test("the directory timer has no healthy reads, retries offline, and stops on reconnect or close", t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let reads = 0;
    const timer = createDirectoryTimer(() => reads++);
    t.mock.timers.tick(600_000);
    assert.equal(reads, 0);
    timer.start();
    t.mock.timers.tick(600_000);
    assert.equal(reads, 10);
    timer.stop();
    t.mock.timers.tick(600_000);
    assert.equal(reads, 10);
    timer.start();
    timer.stop();
    t.mock.timers.tick(60_000);
    assert.equal(reads, 10);
});

test("only a live notice waits, and a closed view drops it", async () => {
    const notices = [], waiting = [], reads = { directory: 0, ownership: 0 };
    const notice = () => new Promise(resolve => notices.push(resolve));
    const alice = "m_" + "A".repeat(43), origin = "https://intercord.test";
    let stopped = 0, shown;
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        createSpread: () => ({ run: read => waiting.push(read), stop: () => stopped++ }),
        refreshWhenShown(refresh) {
            shown = refresh;
            return () => {};
        },
        api: {
            community: async () => {
                reads.directory++;
                return {
                    id: "retro", origin, name: "Retro Games", domain: "intercord.test", memberId: alice, ownerId: alice,
                    membership: { version: 1, direct: true },
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }]
                };
            },
            history: async () => []
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: () => null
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
    ui.render(() => null, {});
    assert.equal(stopped, 1);
});
