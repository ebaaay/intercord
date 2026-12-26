import assert from "node:assert/strict";
import test from "node:test";
import { menuLoader } from "../plugin/menuLoader.ts";
import { sidebarLoader } from "../plugin/sidebarPatch.ts";
import { createRuntime } from "./componentRuntime.mjs";

function open({ bound = false } = {}) {
    const requests = [];
    const runtime = createRuntime();
    const { SidebarLoader } = runtime.load("SidebarLoader.tsx", "SidebarLoader", {
        menuLoader, sidebarLoader, sidebarBound: () => bound,
        extractAndLoadChunks: (...args) => {
            const request = Promise.withResolvers();
            requests.push({ args, ...request });
            return request.promise;
        }
    });
    let mounted = 0;
    // Stands in for the community, which throws if Discord's renderer is absent.
    const Community = () => {
        assert.ok(bound, "The community rendered before Discord's server view loaded");
        mounted++;
        return "community";
    };
    runtime.render(SidebarLoader, { children: { type: Community, props: {} } });
    return { runtime, requests, bind: () => { bound = true; }, get mounted() { return mounted; } };
}

test("a community opened from Friends waits for Discord's server view", async () => {
    const view = open();
    await view.runtime.settle();
    assert.equal(view.runtime.text(), "Loading community…");
    assert.equal(view.mounted, 0);
    assert.equal(view.requests.length, 1);
    const [[find], match] = view.requests[0].args;
    assert.equal(find, sidebarLoader.find);
    assert.equal(match, sidebarLoader.match);
    view.bind();
    view.requests[0].resolve({});
    await view.runtime.settle();
    assert.equal(view.runtime.text(), "community");
});

test("a community opens at once when Discord already loaded its server view", async () => {
    const view = open({ bound: true });
    assert.equal(view.runtime.text(), "community");
    await view.runtime.settle();
    assert.equal(view.requests.length, 0);
});

for (const [label, finish] of [
    ["fails to load", request => request.reject(new Error("offline"))],
    ["loads without the renderer", request => request.resolve({})],
    ["is missing from this Discord build", request => request.resolve(null)]
]) {
    test(`a server view that ${label} shows an error and can be retried`, async () => {
        const view = open();
        await view.runtime.settle();
        finish(view.requests[0]);
        await view.runtime.settle();
        const [alert] = view.runtime.all(({ props }) => props.role === "alert");
        assert.match(view.runtime.text(alert), /community can’t open/);
        assert.equal(view.mounted, 0);

        view.runtime.button("Retry").props.onClick();
        await view.runtime.settle();
        assert.equal(view.runtime.text(), "Loading community…");
        assert.equal(view.requests.length, 2);
        view.bind();
        view.requests[1].resolve({});
        await view.runtime.settle();
        assert.equal(view.runtime.text(), "community");
    });
}

test("the loader pattern reads the chunks and module of Discord's own sidebar route", () => {
    const pattern = new RegExp(sidebarLoader.match.source.replaceAll("\\i", "[$\\w]+"));
    const route = (id, name) => `x=load({createPromise:()=>Promise.all([n.e(${id}1),n.e(${id}2)]).then(n.bind(n,${id})),webpackId:${id},name:"${name}",renderLoader:r})`;
    const source = [route(7, "GuildShopPage"), route(8, "GuildSidebar"), route(9, "GlobalDiscovery")].join();
    assert.ok(source.includes(sidebarLoader.find));
    assert.deepEqual([...source.match(pattern)].slice(1), ["n.e(81),n.e(82)", "8"]);
});
