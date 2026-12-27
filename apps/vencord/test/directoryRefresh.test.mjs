import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createDirectoryRefresh, reconcileDirectory } from "../plugin/directoryRefresh.ts";

const original = {
    id: "retro", origin: "https://games.example", guildSnapshot: { id: "1" },
    messageActions: { version: 1 }, channels: [{ id: "general", name: "general" }]
};
const renamed = { ...original, channels: [{ id: "general", name: "lobby" }] };

function fixture() {
    const requests = [];
    const applied = [];
    const page = { hidden: false };
    const resume = { current: undefined };
    function watch(previous) {
        return createDirectoryRefresh(previous, () => {
            const request = Promise.withResolvers();
            requests.push(request);
            return request.promise;
        }, next => applied.push(next), () => page.hidden, resume);
    }
    return { requests, applied, page, watch, ...watch(original) };
}

test("an in-flight refresh respects revocation without discarding other removals or remaps", async () => {
    const [general] = original.channels;
    const games = { id: "games", discordId: "202" };
    const source = { ...original, channels: [general, games] };
    for (const channels of [[], [general, { ...games, discordId: "303" }]]) {
        const response = Promise.withResolvers();
        let current = source;
        const { refresh } = createDirectoryRefresh(source, () => response.promise, (next, started) => {
            current = reconcileDirectory(started, current, next);
        }, () => false, { current: undefined }, () => current);
        const pending = refresh();
        current = { ...source, channels: [games] };
        response.resolve({ ...source, channels });
        await pending;
        assert.deepEqual(current.channels, channels.slice(1));
    }
});

test("a fresh read may restore a channel revoked before the read started", async () => {
    let current = { ...original, channels: [] };
    const { refresh } = createDirectoryRefresh(original, async () => structuredClone(original), (next, started) => {
        current = reconcileDirectory(started, current, next);
    }, () => false, { current: undefined }, () => current);
    await refresh();
    assert.deepEqual(current, original);
});

test("a reconnect during a directory read gets one trailing refresh, even after failure", async () => {
    for (const first of [original, undefined]) {
        const { refresh, requests, applied } = fixture();
        refresh();
        for (let i = 0; i < 10; i++) refresh();
        assert.equal(requests.length, 1);
        if (first) requests[0].resolve(first);
        else requests[0].reject(new Error("offline"));
        await setImmediate();
        assert.equal(requests.length, 2);
        requests[1].resolve(renamed);
        await setImmediate();
        assert.deepEqual(applied, [renamed]);
        assert.equal(requests.length, 2);
    }
});

test("a failed read is repeated later, and success, a waiting notice or leaving ends that", async () => {
    const requests = [], events = [];
    let again;
    const { refresh, stop } = createDirectoryRefresh(original, () => {
        const request = Promise.withResolvers();
        requests.push(request);
        return request.promise;
    }, () => events.push("applied"), () => false, { current: undefined }, () => original, {
        again(read) {
            events.push("again");
            again = read;
        },
        done: () => events.push("done")
    });
    const answer = async run => {
        run(requests.at(-1));
        await setImmediate();
        return events.splice(0);
    };
    const fail = request => request.reject(new Error("busy"));
    refresh();
    assert.deepEqual(await answer(fail), ["again"]);
    again();
    assert.equal(requests.length, 2);
    // A notice that came during the read asks at once instead.
    refresh();
    assert.deepEqual(await answer(fail), []);
    assert.equal(requests.length, 3);
    assert.deepEqual(await answer(request => request.resolve(structuredClone(original))), ["done"]);
    refresh();
    stop();
    assert.deepEqual(await answer(fail), ["done"], "nothing is repeated after leaving");
});

test("apply a channel removal immediately and hand a queued reconnect to that exact replacement", async () => {
    const { refresh, requests, applied, watch, stop } = fixture();
    const empty = { ...original, channels: [] };
    refresh();
    refresh();
    requests[0].resolve(empty);
    await setImmediate();
    assert.deepEqual(applied, [empty]);
    stop();
    refresh();
    assert.equal(requests.length, 1);

    const replacement = watch(applied[0]);
    assert.equal(requests.length, 2);
    replacement.refresh();
    replacement.refresh();
    requests[1].reject(new Error("offline"));
    await setImmediate();
    assert.equal(requests.length, 3);
    requests[2].resolve(renamed);
    await setImmediate();
    assert.deepEqual(applied, [empty, renamed]);
    watch(renamed);
    assert.equal(requests.length, 3);
});

test("a notice between update and effect cleanup belongs to the replacement", async () => {
    const { refresh, requests, applied, watch, stop } = fixture();
    refresh();
    requests[0].resolve(renamed);
    await setImmediate();
    assert.deepEqual(applied, [renamed]);
    refresh();
    refresh();
    assert.equal(requests.length, 1);
    stop();
    const replacement = watch(renamed);
    assert.equal(requests.length, 2);
    requests[1].reject(new Error("offline"));
    await setImmediate();
    assert.deepEqual(applied, [renamed]);
    assert.equal(requests.length, 2);
    replacement.stop();
});

test("a different effect does not inherit a reconnect for an unrelated snapshot", async () => {
    const { refresh, requests, applied, watch } = fixture();
    refresh();
    refresh();
    requests[0].resolve(renamed);
    await setImmediate();
    assert.deepEqual(applied, [renamed]);
    watch({ ...renamed });
    assert.equal(requests.length, 1);
});

test("a hidden or stopped directory does not start a queued read", async () => {
    for (const stopped of [false, true]) {
        const { refresh, requests, applied, stop, page } = fixture();
        refresh();
        refresh();
        if (stopped) stop();
        else page.hidden = true;
        requests[0].resolve(original);
        await setImmediate();
        refresh();
        assert.equal(requests.length, 1);
        if (!stopped) {
            page.hidden = false;
            refresh();
            assert.equal(requests.length, 2);
            stop();
            requests[1].resolve(renamed);
            await setImmediate();
        }
        assert.deepEqual(applied, []);
    }
});

test("identity changes stop the directory immediately, even with a queued reconnect", async () => {
    for (const change of [{ id: "other" }, { origin: "https://other.example" },
        { guildSnapshot: { id: "2" } }, { messageActions: undefined }, { historyPagination: { version: 1 } }]) {
        const { refresh, requests, applied } = fixture();
        refresh();
        refresh();
        requests[0].resolve({ ...original, ...change });
        await setImmediate();
        refresh();
        assert.equal(requests.length, 1);
        assert.deepEqual(applied, [undefined]);
    }
});

test("removing the historyPagination capability stops the directory", async () => {
    const paginated = { ...original, historyPagination: { version: 1 } };
    const response = Promise.withResolvers();
    const applied = [];
    const { refresh } = createDirectoryRefresh(paginated, () => response.promise, next => applied.push(next),
        () => false, { current: undefined });
    refresh();
    response.resolve({ ...paginated, historyPagination: undefined });
    await setImmediate();
    assert.deepEqual(applied, [undefined]);
});
