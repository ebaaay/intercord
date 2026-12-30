import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { activePinSelector } from "../plugin/messageKeys.ts";

const source = readFileSync(new URL("../plugin/Workspace.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
    fileName: "Workspace.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
});

// Only the host boundary is modeled: the real Workspace registers and removes
// its listeners and owns the deferred callback. The host supplies route changes,
// commits the requested close and removes the focusable element with the slot.
function fixture({ supportsTraversal = true } = {}) {
    const body = {};
    const document = Object.assign(new EventTarget(), { body, activeElement: body, hidden: false });
    const focused = [], frames = new Map();
    let frameId = 0;
    const opener = name => ({
        isConnected: true,
        disabled: false,
        hidden: false,
        laidOut: true,
        visibility: "visible",
        label: name + " · Intercord · " + name + ".example/retro",
        closest(selector) {
            assert.equal(selector, '[hidden],[inert],[aria-hidden="true"]');
            return this.hidden ? this : null;
        },
        getAttribute(attribute) {
            assert.equal(attribute, "aria-label");
            return this.label;
        },
        matches(selector) {
            assert.equal(selector, ":disabled");
            return this.disabled;
        },
        getClientRects() { return this.laidOut ? [{}] : []; },
        focus: options => {
            assert.equal(options.preventScroll, true);
            focused.push(name);
            if (openers[name].isConnected) document.activeElement = openers[name];
        }
    });
    const openers = { first: opener("first"), second: opener("second") };
    const outside = { isConnected: true };
    let visit, pressed, closeCount = 0;
    const rail = new EventTarget();
    rail.contains = node => Object.values(openers).includes(node);
    rail.querySelector = selector => {
        assert.equal(selector, '.ic-rail-icon[aria-selected="true"]');
        return pressed ?? null;
    };
    const sidebar = { parentElement: { querySelector: selector => selector === "nav" ? rail : null }, contains: () => false };
    const page = { contains: node => visit?.heading === node };
    document.querySelector = selector => ({
        '[data-ic-slot="sidebar"]': sidebar,
        '[data-ic-slot="page"]': page
    })[selector] ?? null;

    const routes = [
        { href: "https://discord.test/channels/1/2", state: { channel: "2" } },
        { href: "https://discord.test/channels/3/4", state: { channel: "4" } }
    ];
    let route = 1;
    const entries = routes.map((_, index) => ({ index, key: String(index) }));
    const navigation = new EventTarget();
    Object.defineProperty(navigation, "currentEntry", { get: () => entries[route] });
    const window = new EventTarget();
    if (supportsTraversal) window.navigation = navigation;
    window.location = { get href() { return routes[route].href; } };
    window.history = {
        get state() { return routes[route].state; },
        replaceState(state, _title, href) {
            routes[route] = { state, href: href ?? routes[route].href };
        }
    };
    window.requestAnimationFrame = callback => {
        frames.set(++frameId, callback);
        return frameId;
    };
    window.cancelAnimationFrame = id => { frames.delete(id); };
    window.getComputedStyle = node => ({ visibility: node.visibility });

    const module = { exports: {} };
    const mocks = {
        "@webpack/common": {
            React: {
                createElement: (_type, _props, child) => child,
                useSyncExternalStore: (_subscribe, snapshot) => snapshot()
            },
            useState: () => [undefined, () => {}],
            useLayoutEffect: effect => { visit.cleanup = effect(); }
        },
        "./Community": {},
        "./Membership": {},
        "./PageTitle": {},
        "./SidebarLoader": {},
        "./messageKeys": { activePinSelector, workspaceEscape: () => () => {} }
    };
    runInNewContext(outputText, {
        AbortController,
        document,
        window,
        module,
        exports: module.exports,
        require(name) {
            assert.ok(Object.hasOwn(mocks, name), name);
            return mocks[name];
        }
    });
    const { DiscordSlot, Workspace } = module.exports;
    const hostChild = {};
    const sidebarChild = () => DiscordSlot({ intercordSlot: "sidebar", children: hostChild });
    function close() {
        assert.ok(visit, "Workspace requested exactly one close for the active visit");
        const { heading, cleanup } = visit;
        cleanup();
        heading.isConnected = false;
        if (document.activeElement === heading) document.activeElement = body;
        visit = undefined;
        pressed = undefined;
        closeCount++;
        assert.equal(sidebarChild(), hostChild);
    }
    function open(name) {
        assert.equal(visit, undefined);
        const heading = { isConnected: true };
        visit = { heading };
        pressed = openers[name];
        Workspace({ pin: { address: `${name}.example/retro` }, onClose: close });
        assert.equal(sidebarChild(), null);
        document.activeElement = heading;
        return heading;
    }
    function navigate(destination) {
        const traversal = Object.assign(new Event("navigate"), {
            navigationType: "traverse",
            destination: { ...entries[destination], sameDocument: true }
        });
        navigation.dispatchEvent(traversal);
        route = destination;
        window.dispatchEvent(new Event("popstate"));
    }
    return {
        back: () => navigate(0),
        forward: () => navigate(1),
        flushFrame: () => {
            for (const [id, callback] of frames) {
                frames.delete(id);
                callback();
            }
        },
        assignFocus: target => {
            document.activeElement = target;
            const event = new Event("focusin");
            Object.defineProperty(event, "target", { value: target });
            document.dispatchEvent(event);
        },
        replaceOpener: () => {
            openers.first = { ...openers.first };
        },
        recoveryListeners: () => getEventListeners(document, "focusin").length +
            getEventListeners(document, "visibilitychange").length + getEventListeners(navigation, "navigate").length,
        pendingFrames: () => frames.size,
        document, body, focused, openers, outside, open, close, window,
        sidebarRestored: () => sidebarChild() === hostChild,
        get closeCount() { return closeCount; }
    };
}

test("Back restores the pin after its Workspace-owned focus disappears; Forward does not reopen it", () => {
    const f = fixture();
    const heading = f.open("first");
    f.back();
    assert.equal(heading.isConnected, false);
    assert.equal(f.document.activeElement, f.body);
    assert.equal(f.closeCount, 1);
    f.flushFrame();
    assert.equal(f.document.activeElement, f.openers.first);
    assert.deepEqual(f.focused, ["first"]);

    f.forward();
    f.flushFrame();
    assert.equal(f.window.location.href, "https://discord.test/channels/3/4");
    assert.equal(f.sidebarRestored(), true);
    assert.equal(f.closeCount, 1);
    assert.deepEqual(f.focused, ["first"]);
});

test("Back preserves deliberately outside focus", () => {
    const f = fixture();
    f.open("first");
    f.document.activeElement = f.outside;
    f.back();
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.outside);
    assert.deepEqual(f.focused, []);
});

test("Back yields to host focus assigned after the workspace closes", async () => {
    const f = fixture();
    f.open("first");
    f.back();
    assert.equal(f.document.activeElement, f.body);
    await Promise.resolve().then(() => { f.document.activeElement = f.outside; });
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.outside);
    assert.deepEqual(f.focused, []);
});

test("Back cannot restore a stale pin after another workspace opens and closes on the same route", () => {
    const f = fixture();
    f.open("first");
    f.back();
    const { href } = f.window.location;
    const { state } = f.window.history;
    f.open("second");
    f.close();

    assert.equal(f.window.location.href, href);
    assert.equal(f.window.history.state, state);
    assert.equal(f.openers.first.isConnected, true);
    assert.equal(f.closeCount, 2);
    assert.equal(f.document.activeElement, f.body);
    f.flushFrame();
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
    f.forward();
    f.flushFrame();
    assert.equal(f.closeCount, 2);
    assert.deepEqual(f.focused, []);
});

test("a Forward route change before the Back recovery frame cancels pin focus", () => {
    const f = fixture();
    f.open("first");
    f.back();
    assert.equal(f.window.location.href, "https://discord.test/channels/1/2");
    f.forward();
    assert.equal(f.window.location.href, "https://discord.test/channels/3/4");
    f.flushFrame();

    assert.equal(f.closeCount, 1);
    assert.equal(f.sidebarRestored(), true);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
});

test("Back does not recover focus that belonged to the host and then disappeared", () => {
    const f = fixture();
    f.open("first");
    f.document.activeElement = f.outside;
    f.back();
    assert.equal(f.document.activeElement, f.outside);

    f.outside.isConnected = false;
    f.document.activeElement = f.body;
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
});

test("Back does not call focus on an opener disconnected before recovery", () => {
    const f = fixture();
    f.open("first");
    f.back();
    assert.equal(f.openers.first.isConnected, true);

    f.openers.first.isConnected = false;
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
});

test("a host URL change alone cancels Back recovery", () => {
    const f = fixture();
    f.open("first");
    f.back();
    const { href } = f.window.location;
    const { state } = f.window.history;

    f.window.history.replaceState(state, "", "https://discord.test/channels/5/6");
    assert.notEqual(f.window.location.href, href);
    assert.equal(f.window.history.state, state);
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
});

test("same-URL history state replacement cancels Back recovery", () => {
    const f = fixture();
    f.open("first");
    f.back();
    const { href } = f.window.location;
    const { state } = f.window.history;

    f.window.history.replaceState({ ...state, next: true }, "");
    assert.equal(f.window.location.href, href);
    assert.notEqual(f.window.history.state, state);
    f.flushFrame();
    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
});

test("Forward closes an open Workspace without focusing or reopening its pin", () => {
    const f = fixture();
    f.back();
    const heading = f.open("first");
    f.forward();
    f.flushFrame();

    assert.equal(heading.isConnected, false);
    assert.equal(f.closeCount, 1);
    assert.equal(f.sidebarRestored(), true);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
    assert.equal(f.recoveryListeners(), 0);
});

test("unclassified popstate still closes Workspace without trying to restore focus", () => {
    const f = fixture({ supportsTraversal: false });
    f.open("first");
    f.back();
    f.flushFrame();

    assert.equal(f.closeCount, 1);
    assert.equal(f.sidebarRestored(), true);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
    assert.equal(f.recoveryListeners(), 0);
    assert.equal(f.pendingFrames(), 0);
});

test("transient host focus vetoes Back recovery even after that host focus is gone", () => {
    const f = fixture();
    f.open("first");
    f.back();
    assert.equal(f.document.activeElement, f.body);

    f.assignFocus(f.outside);
    f.outside.isConnected = false;
    f.document.activeElement = f.body;
    f.flushFrame();

    assert.equal(f.closeCount, 1);
    assert.equal(f.document.activeElement, f.body);
    assert.deepEqual(f.focused, []);
    assert.equal(f.recoveryListeners(), 0);
    assert.equal(f.pendingFrames(), 0);
});

const openerChanges = [
    ["left the rail but stayed connected", f => f.replaceOpener()],
    ["was relabeled for a different pin", f => { f.openers.first.label = "Another pin"; }],
    ["was disabled", f => { f.openers.first.disabled = true; }],
    ["was hidden", f => { f.openers.first.hidden = true; }],
    ["lost its layout box", f => { f.openers.first.laidOut = false; }],
    ["lost CSS visibility", f => { f.openers.first.visibility = "hidden"; }]
];

for (const [description, change] of openerChanges) {
    test("Back does not focus an opener that " + description, () => {
        const f = fixture();
        f.open("first");
        f.back();
        change(f);
        f.flushFrame();

        assert.equal(f.closeCount, 1);
        assert.equal(f.document.activeElement, f.body);
        assert.deepEqual(f.focused, []);
        assert.equal(f.recoveryListeners(), 0);
    });
}
