import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";

import { captureAdmissionFocus } from "../plugin/admissionFocus.ts";

const owner = { accountId: "account-a", address: "a.example/retro", visit: "visit-a", origin: "https://a.example", id: "retro" };
const channel = { id: "general", discordId: "1337" };

function fixture() {
    const body = {};
    const waiting = { isConnected: true };
    const outside = {};
    const page = Object.assign(new EventTarget(), { body, activeElement: waiting, hidden: false });
    const region = { ownerDocument: page, contains: target => target === waiting };
    const requests = [];
    const heading = {
        isConnected: true,
        laidOut: true,
        unavailable: false,
        tabIndex: 0,
        closest: () => heading.unavailable ? heading : null,
        getClientRects: () => heading.laidOut ? [{}] : [],
        hasAttribute: () => false,
        focus: options => requests.push(options)
    };
    page.defaultView = { getComputedStyle: () => ({ visibility: "visible" }) };
    const title = { closest: () => heading };
    const focus = captureAdmissionFocus(region, owner);
    assert.ok(focus);
    const leave = () => {
        focus.depart();
        waiting.isConnected = false;
        page.activeElement = body;
    };
    const activate = (next = owner, room = channel) => {
        focus.approve();
        leave();
        focus.expectChannel(next, room);
    };
    const assignFocus = target => {
        page.activeElement = target;
        const event = new Event("focusin");
        Object.defineProperty(event, "target", { value: target });
        page.dispatchEvent(event);
    };
    return { page, body, waiting, outside, heading, title, region, requests, focus, activate, leave, assignFocus };
}

test("only the admitted, detached and still-owned prompt can focus the selected heading, once", () => {
    const f = fixture();
    f.activate();
    f.focus.restore(owner, channel, f.title);
    f.focus.restore(owner, channel, f.title);
    assert.deepEqual(f.requests, [{ preventScroll: true }]);
    assert.equal(f.heading.tabIndex, -1);
    assert.equal(getEventListeners(f.page, "focusin").length, 0);
});

test("admission focus cancels if the account, host, attempt or selected channel changes", () => {
    for (const [label, changed, room] of [
        ["account", { ...owner, accountId: "account-b" }, channel],
        ["saved address", { ...owner, address: "b.example/retro" }, channel],
        ["host origin", { ...owner, origin: "https://b.example" }, channel],
        ["host community", { ...owner, id: "other" }, channel],
        ["attempt", { ...owner, visit: "visit-b" }, channel],
        ["channel", owner, { ...channel, id: "other" }],
        ["channel binding", owner, { ...channel, discordId: "100" }]
    ]) {
        const f = fixture();
        f.activate();
        f.focus.restore(changed, room, f.title);
        assert.deepEqual(f.requests, [], label);
        assert.equal(getEventListeners(f.page, "focusin").length, 0, label);
    }
});

test("a different account or host cannot nominate a heading before the channel loads", () => {
    for (const next of [{ ...owner, accountId: "account-b" }, { ...owner, origin: "https://b.example" }]) {
        const f = fixture();
        f.activate(next);
        f.focus.restore(owner, channel, f.title);
        assert.deepEqual(f.requests, []);
        assert.equal(getEventListeners(f.page, "focusin").length, 0);
    }
});

test("lost focus during the pending prompt or directory load cannot be recovered after it returns", () => {
    for (const when of ["waiting", "loading"]) {
        const f = fixture();
        if (when === "waiting") {
            f.assignFocus(f.outside);
            f.assignFocus(f.waiting);
        }
        f.activate();
        if (when === "loading") {
            f.assignFocus(f.outside);
            f.page.activeElement = f.body;
        }
        f.focus.restore(owner, channel, f.title);
        assert.deepEqual(f.requests, [], when);
        assert.equal(getEventListeners(f.page, "focusin").length, 0);
    }
});

test("no admission handoff for a still-connected control, a retired visit or an unavailable heading", () => {
    for (const [description, change] of [
        ["unretired focus owner", f => { f.waiting.isConnected = true; }],
        ["retired visit", f => f.focus.cancel()],
        ["unmounted heading", f => { f.heading.isConnected = false; }],
        ["inaccessible heading", f => { f.heading.unavailable = true; }],
        ["layoutless heading", f => { f.heading.laidOut = false; }]
    ]) {
        const f = fixture();
        f.activate();
        change(f);
        f.focus.restore(owner, channel, f.title);
        assert.deepEqual(f.requests, [], description);
        assert.equal(getEventListeners(f.page, "focusin").length, 0, description);
    }
});

test("dismissal or loss of focus before prompt detachment never authorizes recovery", () => {
    for (const when of ["not approved", "blur before removal"]) {
        const f = fixture();
        if (when === "blur before removal") {
            f.focus.approve();
            f.page.activeElement = f.body;
        }
        f.leave();
        f.focus.expectChannel(owner, channel);
        f.focus.restore(owner, channel, f.title);
        assert.deepEqual(f.requests, [], when);
        assert.equal(getEventListeners(f.page, "focusin").length, 0);
    }
});
