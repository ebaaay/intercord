import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Capture the local virtualized row and the actual item supplied to the host menu.
function fixture(preferences = {}) {
    let menu;
    const saves = [];
    const store = {
        get: async () => ({ seen: new Map([["general", "m1"]]), ...preferences }),
        set: async (key, data) => saves.push(structuredClone(data))
    };
    const stub = () => {};
    const host = {
        findComponentByCodeLazy: stub, findExportedComponentLazy: stub, findCssClassesLazy: () => ({ modeUnreadImportant: "unread" }),
        findByCodeLazy: key => key.includes("GUILD_TEXT") ? channel => channel : stub,
        classes: (...names) => names.filter(Boolean).join(" "), getIntlMessageFromHash: key => key,
        useMemo: make => make(), useRef: stub, useState: value => [value], useLayoutEffect: stub,
        Menu: { MenuItem: "item", MenuCheckboxItem: "checkbox" },
        findByPropsLazy: () => ({ dangerouslyConstructGuildRecordFromUntypedObject: value => value }),
        extractAndLoadChunks: async () => { throw new Error("Offline"); },
        ContextMenuApi: { openContextMenuLazy(event, load) { menu = load().then(render => render()); } }
    };
    const React = {
        createElement: (type, props, ...children) => ({ ...props, type, children }),
        isValidElement: item => !!item?.props,
        Children: { map: (children, render) => children.map(render).filter(Boolean) }
    };
    host.React = React;
    function load(file, modules = {}) {
        const source = readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
        const { outputText } = ts.transpileModule(source, {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
        });
        const exports = {};
        runInNewContext(outputText, { exports, React, clearTimeout, require: name => modules[name] ?? host });
        return exports;
    }
    const menuModule = load("ChannelMenu.tsx", { "./menuLoader": load("menuLoader.ts") });
    menuModule.bindChannelMenu(groups => groups["mark-as-read-or-favorite"]);
    const list = load("GuildChannels.tsx", { "./listNavigator": { useRowNavigator: () => ({ containerProps: { ref: {} } }), useKeptFocus: stub }, "./ChannelMenu": menuModule, "./viewIds": load("viewIds.ts") });
    list.bindList(function () { return row => this.renderRow({ section: 0, row }); });
    const ids = { category: stub };
    async function open(read, channels, index) {
        const row = list.GuildChannels({ channels, read, selected: "general", ids }).children[0](index);
        row.onContextMenu({ preventDefault: stub, stopPropagation: stub });
        const [child] = (await menu).children;
        return { row, item: child.type(child) };
    }
    const guild = load("GuildMenu.tsx", { "./menuLoader": load("menuLoader.ts") });
    async function toggles(read, ids) {
        if (ids) {
            const items = ids.map(id => ({ props: { id, action: assert.fail } }));
            guild.bindGuildMenu(() => ({ props: { children: [{ props: { children: items } }] } }));
        }
        guild.openGuildMenu({ preventDefault: stub, stopPropagation: stub }, { read });
        function find(node) {
            if (Array.isArray(node)) return node.flatMap(find);
            if (typeof node?.type === "function") return find(node.type(node));
            if (node?.type === "checkbox") return [node];
            return node?.children?.flatMap(find) ?? [];
        }
        return find(await menu);
    }
    const { createReadTracker, observeReadTail } = load("readState.ts", { "@api/DataStore": store });
    // Every item of the first group, for a menu that offers more than one.
    async function group(read, channel) {
        const row = list.GuildChannels({ channels: [channel], read, selected: "", ids }).children[0](0);
        row.onContextMenu({ preventDefault: stub, stopPropagation: stub });
        const [child] = (await menu).children;
        return [child.type(child)].flat();
    }
    async function serverItems(read) {
        const items = [{ props: { id: "mark-guild-read", label: "Mark As Read" } }];
        guild.bindGuildMenu(() => ({ props: { children: [{ props: { children: items } }] } }));
        guild.openGuildMenu({ preventDefault: stub, stopPropagation: stub }, { read });
        const found = [];
        (function find(node) {
            if (Array.isArray(node)) return node.forEach(find);
            if (typeof node?.type === "function") return find(node.type(node));
            if (/^mark-/.test(node?.id)) found.push(node);
            node?.children?.forEach(find);
        })(await menu);
        return found;
    }
    return { group, serverItems, createReadTracker, observeReadTail, open, saves, toggles, channels: props => list.GuildChannels({ ...props, ids }).children[0] };
}

test("the active channel can be marked read even with its unread badge hidden", async t => {
    const { createReadTracker, observeReadTail, open, saves } = fixture();
    const channels = [{ id: "general", latestMessageId: "m1" }, { id: "news", latestMessageId: "n1" }];
    const tracker = createReadTracker(channels);
    t.after(tracker.subscribe("local", () => {}));
    await setImmediate();
    assert.equal((await open(tracker.snapshot(), channels, 0)).item.disabled, true);

    // A new message arrives during a search. The filtered viewport does not acknowledge it.
    const updated = [{ ...channels[0], latestMessageId: "m2" }, channels[1]];
    tracker.updateChannels(updated);
    observeReadTail({}, "search", () => assert.fail("filtered history acknowledged"));
    const read = tracker.snapshot();
    assert.ok(read.unread.has("general"));
    const other = await open(read, updated, 1);
    assert.equal(other.row.showUnread, true);
    assert.equal(other.item.disabled, false);

    const { row, item } = await open(read, updated, 0);
    assert.equal(row.showUnread, false);
    assert.doesNotMatch(row.className, /\bunread\b/);
    assert.equal(item.id, "mark-channel-read");
    assert.equal(item.disabled, false);
    assert.equal(saves.length, 0);
    item.action();
    assert.deepEqual([...tracker.snapshot().unread], ["news"]);
    assert.deepEqual(saves.map(save => [...save.seen]), [[["general", "m2"]]]);
    assert.equal((await open(tracker.snapshot(), updated, 0)).item.disabled, true);
});

test("the server menu can restore hidden channels even without the native mute toggle", async t => {
    const { createReadTracker, channels, toggles, saves } = fixture({ hideMuted: true, muted: new Set(["news"]) });
    const directory = [{ id: "general" }, { id: "news" }];
    const tracker = createReadTracker(directory);
    t.after(tracker.subscribe("local", () => {}));
    await setImmediate();
    const news = () => channels({ channels: directory, read: tracker.snapshot(), selected: "general" })(1);
    const id = "hide-muted-channels";
    // Missing chunk, empty projection, partial menu, native item and duplicate native item.
    for (const ids of [undefined, ["unknown"], ["invite-people"], ["invite-people", id], [id, id]]) {
        assert.equal(news(), null);
        const before = saves.length;
        const items = await toggles(tracker.snapshot(), ids);
        assert.equal(items.length, 1, ids?.join(",") ?? "missing renderer");
        assert.equal(items[0].id, id);
        assert.equal(items[0].checked, true);
        items[0].action();
        assert.equal(news()?.id, "ic-channel-news");
        assert.equal(saves.length, before + 1);
        assert.equal(saves.at(-1).hideMuted, false);
        assert.deepEqual([...saves.at(-1).muted], ["news"]);
        const [toggle] = await toggles(tracker.snapshot());
        assert.equal(toggle.checked, false);
        toggle.action();
        assert.equal(news(), null);
        // An unopened server has no read tracker to change.
        assert.deepEqual(await toggles(undefined), []);
    }
});

test("mark unread is offered only when the host keeps read state", async () => {
    const { group, serverItems } = fixture();
    const calls = [];
    const guest = { unread: new Set(["news"]), muted: new Set(), pinned: new Set(), markRead: (...args) => calls.push(["read", ...args]), markAll: () => calls.push(["all"]) };
    const member = { ...guest, markUnread: id => calls.push(["unread", id]) };
    const news = { id: "news", latestMessageId: "msg-3" }, general = { id: "general", latestMessageId: "msg-5" };
    assert.deepEqual((await group(guest, news)).map(item => item.id), ["mark-channel-read"]);
    assert.deepEqual((await serverItems(guest)).map(item => item.id), ["mark-guild-read"]);

    const [read, unread] = await group(member, general);
    assert.deepEqual([read.disabled, unread.id, unread.disabled], [true, "mark-channel-unread", false]);
    unread.action();
    const [again, disabled] = await group(member, news);
    assert.deepEqual([again.disabled, disabled.disabled], [false, true]);
    again.action();
    assert.equal((await group(member, { id: "empty" }))[1].disabled, true);
    for (const item of await serverItems(member)) item.action();
    assert.deepEqual(calls, [["unread", "general"], ["read", "news", "msg-3"], ["all"]]);
});
