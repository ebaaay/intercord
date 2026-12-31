import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const room = {
    address: "c.test", server: { origin: "https://c.test", id: "r", members: [], memberPins: { version: 1 } },
    session: { visit: "v", check() {} }, channel: { id: "general", name: "general" }
};
const pin = n => ({
    message: { id: "msg-" + n, authorId: "a", content: "row" + n + ";", createdAt: "2026-12-01T12:00:00.000Z" }
});

function list(position = { pages: 1, scroll: 0 }) {
    const ui = createRuntime(), pending = [], calls = [];
    let most = 0, closed = 0, shown = true;
    const { PinList } = ui.load("PinsPopout.tsx", "PinList", {
        MemberAvatar: () => null,
        memberPins: { pins(...args) {
            const request = Promise.withResolvers();
            calls.push(args.at(-1));
            pending.push(request);
            most = Math.max(most, pending.length);
            return request.promise;
        } }
    });
    const props = { room, visit: "v", allowed: true, reading: {}, position, close() { closed++; } };
    const Host = props => shown ? ui.element(PinList, props) : null;
    return {
        ui, calls, most: () => most, closed: () => closed,
        hide() { shown = false; }, show() { shown = true; },
        render: change => ui.render(Host, { ...props, change }),
        async answer(rows, next) {
            pending.shift().resolve(rows === "revoked" ? rows : { pins: rows.map(pin), next });
            await ui.settle();
        },
        async fail() { pending.shift().reject(new Error("unavailable")); await ui.settle(); },
        rows: () => [...ui.text().matchAll(/row(\d+);/g)].map(match => Number(match[1]))
    };
}

test("closing during a read and reopening keeps one request in flight", async () => {
    const l = list();
    l.render("0");
    l.hide();
    l.render("0");
    l.show();
    l.render("0");
    await l.ui.settle();
    assert.equal(l.calls.length, 1);
    await l.answer([1]);
    assert.equal(l.calls.length, 2);
    assert.equal(l.most(), 1);
    await l.answer([2]);
    assert.deepEqual(l.rows(), [2]);
});

test("the first accepted page appears even if every read gets a live change", async () => {
    const l = list();
    l.render("0");
    for (let i = 1; i <= 20; i++) {
        l.render(String(i));
        await l.answer([1, 2]);
        assert.deepEqual(l.rows(), [1, 2]);
        assert.doesNotMatch(l.ui.text(), /Loading pinned messages/);
    }
});

test("load more appends before a queued refresh and keeps the deeper page count", async () => {
    const l = list();
    l.render("0");
    await l.answer([3, 2], "c");
    l.ui.button("Load more").props.onClick();
    l.render("1");
    await l.answer([1]);
    assert.deepEqual(l.rows(), [3, 2, 1]);
    await l.answer([4, 3], "d");
    assert.deepEqual(l.rows(), [3, 2, 1]);
    await l.answer([2, 1]);
    assert.deepEqual(l.rows(), [4, 3, 2, 1]);
    assert.deepEqual(l.calls, [undefined, "c", undefined, "d"]);
});

test("overlapping pages keep their order without duplicates", async () => {
    const l = list({ pages: 2, scroll: 0 });
    l.render("0");
    await l.answer([4, 3], "c");
    await l.answer([3, 2]);
    assert.deepEqual(l.rows(), [4, 3, 2]);
});

test("a failed refresh keeps the displayed pages and retry replaces them together", async () => {
    const l = list({ pages: 2, scroll: 0 });
    l.render("0");
    await l.answer([4, 3], "c");
    await l.answer([2]);
    l.render("1");
    await l.answer([5, 4], "d");
    await l.fail();
    assert.deepEqual(l.rows(), [4, 3, 2]);
    l.ui.button("Retry").props.onClick();
    await l.answer([5, 4], "d");
    await l.answer([3, 2]);
    assert.deepEqual(l.rows(), [5, 4, 3, 2]);
});

test("a failed load more keeps the displayed pages and retries their cursor", async () => {
    const l = list();
    l.render("0");
    await l.answer([4, 3], "c");
    l.ui.button("Load more").props.onClick();
    await l.fail();
    assert.deepEqual(l.rows(), [4, 3]);
    l.ui.button("Retry").props.onClick();
    assert.equal(l.calls.at(-1), "c");
    await l.answer([2]);
    assert.deepEqual(l.rows(), [4, 3, 2]);
});

test("a revoked response closes the list only if that list is still open", async () => {
    const active = list();
    active.render("0");
    await active.answer("revoked");
    assert.equal(active.closed(), 1);

    const closed = list();
    closed.render("0");
    closed.hide();
    closed.render("0");
    await closed.answer("revoked");
    assert.equal(closed.closed(), 0);
});
