import assert from "node:assert/strict";
import test from "node:test";
import { menuLoader } from "../plugin/menuLoader.ts";
import { serverViewLoaders } from "../plugin/sidebarPatch.ts";
import { createRuntime } from "./componentRuntime.mjs";

const { find, sidebar, channel } = serverViewLoaders;

// Just enough DOM for focus: one element per rendered node, and focus returns to
// body when the focused element leaves.
function dom() {
    const timers = new Map();
    const body = {}, outside = {};
    const document = Object.assign(new EventTarget(), { body, activeElement: body, hidden: false });
    const page = Object.assign(new EventTarget(), {
        ownerDocument: document, tabIndex: undefined,
        focus() { document.activeElement = page; },
        blur() { document.activeElement = body; page.dispatchEvent(new Event("blur")); },
        contains: node => node === page, querySelector: () => null,
        removeAttribute(name) { if (name === "tabindex") page.tabIndex = undefined; }
    });
    let shown;
    function commit(tree, all) {
        const [node] = all(({ props }) => props.ref && props.role);
        if (node && shown?.key === node.key) return;
        if (shown && [shown, shown.button].includes(document.activeElement)) document.activeElement = body;
        if (!node) return shown = undefined;
        const button = { focus() { document.activeElement = button; } };
        shown = {
            key: node.key, button,
            focus() { if (node.props.tabIndex === -1) document.activeElement = shown; },
            contains: target => target === shown || target === button,
            querySelector: selector => selector === "button" && node.props.role === "alert" ? button : null
        };
        node.props.ref.current = shown;
    }
    let id = 0;
    const globals = {
        document,
        setTimeout: (run, delay) => { timers.set(++id, { run, delay }); return id; },
        clearTimeout: timer => { timers.delete(timer); }
    };
    return { document, body, outside, page, commit, globals, timers, get shown() { return shown; } };
}

function open(...loaded) {
    const bound = new Set(loaded);
    const requests = new Map();
    const view = dom();
    const runtime = createRuntime(view);
    const { SidebarLoader } = runtime.load("SidebarLoader.tsx", "SidebarLoader", {
        menuLoader, serverViewLoaders,
        sidebarBound: () => bound.has(sidebar), channelViewBound: () => bound.has(channel),
        extractAndLoadChunks: (code, match) => {
            assert.equal(code, find);
            const request = Promise.withResolvers();
            requests.set(match, request);
            return request.promise;
        }
    });
    let mounted = 0;
    // Stands in for the community, which throws if either renderer is absent.
    const Community = () => {
        assert.equal(bound.size, 2, "The community rendered before Discord's server view loaded");
        mounted++;
        return "community";
    };
    runtime.render(SidebarLoader, { page: view.page, children: { type: Community, props: {} } });
    return {
        dom: view, runtime, requests, get mounted() { return mounted; },
        async fail() {
            requests.get(channel).reject(new Error("offline"));
            await runtime.settle();
        },
        async retry() {
            requests.clear();
            runtime.button("Retry").props.onClick();
            await runtime.settle();
        },
        async arrive(...parts) {
            for (const part of parts) {
                bound.add(part);
                requests.get(part).resolve({});
            }
            await runtime.settle();
        }
    };
}

for (const [label, loaded, order] of [
    ["from Friends", [], [sidebar, channel]],
    ["from Friends when the channel view arrives first", [], [channel, sidebar]],
    ["early on a server page, with only the sidebar loaded", [sidebar], [channel]],
    ["early on a server page, with only the channel view loaded", [channel], [sidebar]]
]) {
    test("a community opened " + label + " waits for both parts of Discord's server view", async () => {
        const view = open(...loaded);
        await view.runtime.settle();
        assert.deepEqual([...view.requests.keys()], [sidebar, channel]);
        for (const part of [sidebar, channel]) if (loaded.includes(part)) view.requests.get(part).resolve({});
        for (const part of order) {
            await view.runtime.settle();
            assert.equal(view.runtime.text().trim(), "Loading community…");
            assert.equal(view.mounted, 0);
            await view.arrive(part);
        }
        assert.equal(view.runtime.text(), "community");
    });
}

test("a community opens at once when Discord already loaded its server view", async () => {
    const view = open(sidebar, channel);
    assert.equal(view.runtime.text(), "community");
    await view.runtime.settle();
    assert.equal(view.requests.size, 0);
});

for (const [part, other] of [[sidebar, channel], [channel, sidebar]]) {
    for (const [label, finish] of [
        ["fails to load", request => request.reject(new Error("offline"))],
        ["loads without its renderer", request => request.resolve({})],
        ["is missing from this Discord build", request => request.resolve(null)]
    ]) {
        test(`a ${part === sidebar ? "sidebar" : "channel view"} that ${label} shows an error and can be retried`, async () => {
            const view = open();
            await view.runtime.settle();
            await view.arrive(other);
            finish(view.requests.get(part));
            await view.runtime.settle();
            const [alert] = view.runtime.all(({ props }) => props.role === "alert");
            assert.match(view.runtime.text(alert), /community can’t open/);
            assert.equal(view.mounted, 0);

            await view.retry();
            assert.equal(view.runtime.text().trim(), "Loading community…");
            await view.arrive(sidebar, channel);
            assert.equal(view.runtime.text(), "community");
        });
    }
}

test("the first load leaves focus on the sidebar icon", async () => {
    const view = open();
    view.dom.document.activeElement = view.dom.outside;
    await view.runtime.settle();
    await view.fail();
    assert.equal(view.dom.document.activeElement, view.dom.outside);
    // A pointer can press Retry without focusing it.
    await view.retry();
    await view.arrive(sidebar, channel);
    assert.equal(view.dom.document.activeElement, view.dom.outside);
});

test("Retry keeps keyboard focus through another failure and into the community", async () => {
    const view = open();
    const { document, page } = view.dom;
    await view.runtime.settle();
    await view.fail();
    for (let attempt = 0; attempt < 2; attempt++) {
        document.activeElement = view.dom.shown.button;
        await view.retry();
        assert.equal(document.activeElement, view.dom.shown);
        assert.equal(view.dom.shown.key, "loading");
        if (attempt) break;
        await view.fail();
        assert.equal(document.activeElement, view.dom.shown.button);
    }
    await view.arrive(sidebar, channel);
    assert.equal(document.activeElement, page);
    assert.equal(page.tabIndex, -1);
    // Discord gets its page element back unchanged.
    page.blur();
    assert.equal(page.tabIndex, undefined);
});

test("Retry does not take focus back from a user who moved on", async () => {
    for (const succeed of [true, false]) {
        const view = open();
        const { document, outside } = view.dom;
        await view.runtime.settle();
        await view.fail();
        document.activeElement = view.dom.shown.button;
        await view.retry();
        document.activeElement = outside;
        await (succeed ? view.arrive(sidebar, channel) : view.fail());
        assert.equal(document.activeElement, outside);
    }
});

test("loading and failing use separate live regions", async () => {
    const view = open();
    const region = role => view.runtime.all(({ props }) => props.role === role)[0];
    await view.runtime.settle();
    const loading = region("status").key;
    await view.fail();
    assert.ok(loading);
    assert.ok(region("alert").key);
    assert.notEqual(region("alert").key, loading);
});

test("a slow load says so after ten seconds and starts over on Retry", async () => {
    const view = open();
    const { timers } = view.dom;
    await view.runtime.settle();
    const [{ run, delay }] = timers.values();
    assert.equal(delay, 10_000);
    run();
    await view.runtime.settle();
    assert.match(view.runtime.text(), /^\s*Loading community….*longer than usual/);
    await view.fail();
    assert.equal(timers.size, 0);
    await view.retry();
    assert.equal(view.runtime.text().trim(), "Loading community…");
    assert.equal(timers.size, 1);
    await view.arrive(sidebar, channel);
    assert.equal(timers.size, 0);
});

test("the workspace mounts membership only after Discord's server view loads", async () => {
    const { document, page, globals } = dom();
    const rail = Object.assign(new EventTarget(), { querySelector: () => null });
    const slot = { parentElement: { querySelector: () => rail }, contains: () => false };
    document.querySelector = selector => ({ '[data-ic-slot="sidebar"]': slot, '[data-ic-slot="page"]': page })[selector] ?? null;
    document.defaultView = Object.assign(new EventTarget(), { innerWidth: 500 });
    let bound = false, mounts = 0;
    const request = Promise.withResolvers();
    const runtime = createRuntime({ globals: { ...globals, window: document.defaultView } });
    const { Workspace } = runtime.load("Workspace.tsx", "Workspace", {
        menuLoader, serverViewLoaders, sidebarBound: () => bound, channelViewBound: () => bound,
        extractAndLoadChunks: () => request.promise,
        Membership: () => { mounts++; return "membership"; }
    });
    runtime.render(Workspace, { reads: new Map(), pin: { name: "Retro", address: "host.test" }, accountId: "1", onClose: assert.fail });
    await runtime.settle();
    assert.equal(mounts, 0);
    assert.equal(runtime.text().trim(), "Loading community…");
    bound = true;
    request.resolve({});
    await runtime.settle();
    assert.equal(runtime.text(), "membership");
    assert.ok(mounts > 0);
});

test("the channel view names a missing renderer", () => {
    const { ChannelView, channelViewBound } = createRuntime().load("ChannelView.tsx", "ChannelView", { ChannelView: undefined });
    assert.equal(channelViewBound(), false);
    assert.throws(() => ChannelView({}), { message: "Discord channel view renderer unavailable" });
});

test("the loader patterns read the chunks and module of Discord's own routes", () => {
    const route = (id, name) => `load({createPromise:()=>Promise.all([n.e(${id}1),n.e(${id}2)]).then(n.bind(n,${id})),webpackId:${id},name:"${name}",renderLoader:r})`;
    const channelRoute = 'load({createPromise:async function(){let e=init(),t=await Promise.all([n.e(91),n.e(92)]).then(n.bind(n,9));return await e,t},webpackId:9,name:"Channel",renderLoader:r})';
    const source = [route(6, "GuildShopPage"), route(7, "ChannelSettings"), route(8, "GuildSidebar"), channelRoute, route(5, "GlobalDiscovery")].join();
    assert.ok(find.every(code => source.includes(code)));
    for (const [match, id] of [[sidebar, "8"], [channel, "9"]]) {
        const [, chunks, entry] = source.match(new RegExp(match.source.replaceAll("\\i", "[$\\w]+")));
        assert.deepEqual([chunks, entry], [`n.e(${id}1),n.e(${id}2)`, id]);
    }
});
