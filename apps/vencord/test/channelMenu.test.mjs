import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Capture the local virtualized row and the actual item supplied to the host menu.
function fixture(preferences = {}, i18n) {
    let menu;
    const saves = [];
    const store = {
        get: async () => ({ seen: new Map([["general", "m1"]]), ...preferences }),
        set: async (key, data) => saves.push(structuredClone(data))
    };
    const stub = () => {};
    const host = {
        i18n,
        useCallIn: stub, findComponentByCodeLazy: stub, findExportedComponentLazy: stub, findCssClassesLazy: () => ({ modeUnreadImportant: "unread" }),
        findByCodeLazy: key => key.includes("GUILD_TEXT") ? channel => channel : stub,
        classes: (...names) => names.filter(Boolean).join(" "), getIntlMessageFromHash: key => key,
        useMemo: make => make(), useRef: stub, useState: value => [value], useLayoutEffect: stub,
        Menu: { MenuItem: "item", MenuCheckboxItem: "checkbox" },
        findByPropsLazy: () => ({ dangerouslyConstructGuildRecordFromUntypedObject: value => value }),
        extractAndLoadChunks: async () => { throw new Error("Offline"); },
        ContextMenuApi: {
            openContextMenuLazy(event, load) { menu = load().then(render => render()); },
            openContextMenu(event, render) { menu = render(); }
        }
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
    const text = load("discordText.tsx");
    const admin = load("ChannelAdminMenu.tsx", { "./discordText": text });
    const menuModule = load("ChannelMenu.tsx", { "./menuLoader": load("menuLoader.ts"), "./ChannelAdminMenu": admin });
    menuModule.bindChannelMenu(groups => groups["mark-as-read-or-favorite"]);
    const list = load("GuildChannels.tsx", { "./listNavigator": { useRowNavigator: () => ({ containerProps: { ref: {} } }), useKeptFocus: stub }, "./ChannelMenu": menuModule, "./ChannelAdminMenu": admin, "./viewIds": load("viewIds.ts") });
    list.bindList(function () { return row => this.renderRow({ section: 0, row }); });
    const ids = { category: stub };
    async function open(read, channels, index) {
        const row = list.GuildChannels({ channels, read, selected: "general", ids }).children[0](index);
        row.onContextMenu({ preventDefault: stub, stopPropagation: stub });
        const [boundary] = (await menu).children;
        const [child] = boundary.children;
        return { row, item: child.type(child) };
    }
    // What the menu of a channel, or of the first category, offers to a manager.
    async function managed(props) {
        menuModule.bindChannelMenu(groups => groups["developer-actions"]);
        const targets = [], manage = target => targets.push({ ...target });
        list.bindList(function () { return this; });
        const view = list.GuildChannels({ ids: { guild: "1", category: key => key }, read: { hideMuted: false, muted: new Set(), pinned: new Set(), unread: new Set() }, selected: "", manage, ...props }).children[0];
        const event = { preventDefault: stub, stopPropagation: stub };
        async function items(open) {
            menu = undefined;
            open();
            const found = [];
            const visit = node => {
                if (Array.isArray(node)) node.forEach(visit);
                else if (typeof node?.type === "function") visit(node.type(node));
                else if (node?.type === "item") found.push(node);
                else node?.children?.forEach(visit);
            };
            visit(await menu);
            for (const item of found) item.action();
            const labels = found.map(item => item.label);
            return [labels, targets.splice(0)];
        }
        return {
            row: (section, row) => items(() => view.renderRow({ section, row }).onContextMenu(event)),
            section: view.renderSection, category: section => items(() => view.renderSection({ section }).onContextMenuCapture(event))
        };
    }
    const guild = load("GuildMenu.tsx", { "./discordText": text, "./menuLoader": load("menuLoader.ts") });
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
    // The entries that the server menu adds of its own, by ID.
    async function entries(props) {
        guild.openGuildMenu({ preventDefault: stub, stopPropagation: stub }, props);
        const found = new Map();
        function visit(node) {
            if (Array.isArray(node)) return node.forEach(visit);
            if (typeof node?.type === "function") return visit(node.type(node));
            if (node?.type === "item") found.set(node.id, node);
            node?.children?.forEach(visit);
        }
        visit(await menu);
        return found;
    }
    function includeServerMark() {
        const items = [{ props: { id: "mark-guild-read", label: "Mark As Read" } }];
        guild.bindGuildMenu(() => ({ props: { children: [{ props: { children: items } }] } }));
    }
    return { createReadTracker, observeReadTail, open, saves, toggles, entries, managed, includeServerMark, menuName: async () => (await menu)["aria-label"], channels: props => list.GuildChannels({ ...props, ids }).children[0] };
}

test("the category menu is named in Discord's words, or in English without them", async () => {
    // Discord's Spanish message "Category". Any other hash has none.
    for (const [i18n, name] of [
        [{ t: { vHCZwr: "category" }, intl: { string: key => key === "category" ? "Categoría" : "" } }, "Categoría"],
        [{ t: {}, intl: { string: () => "" } }, "Category"]
    ]) {
        const { managed, menuName } = fixture({}, i18n);
        const view = await managed({
            channels: [{ id: "general", name: "general", type: "text" }, { id: "chess", name: "chess", type: "text", categoryId: "games" }],
            categories: [{ id: "games", name: "Games" }]
        });
        await view.category(1);
        assert.equal(await menuName(), name);
    }
});

test("the server menu offers the community's settings only to who may change them", async () => {
    const { entries } = fixture();
    const pressed = [];
    const edit = () => pressed.push("shortcut"), settings = () => pressed.push("settings");
    const member = await entries({ edit });
    assert.equal(member.has("intercord-settings"), false);
    member.get("intercord-edit").action();
    const manager = await entries({ edit, settings });
    manager.get("intercord-settings").action();
    manager.get("intercord-edit").action();
    assert.deepEqual(pressed, ["shortcut", "settings", "shortcut"]);
});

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

test("the menus of channels and categories offer changes only to who may make them", async () => {
    const { managed } = fixture();
    const channels = [{ id: "general", name: "general", type: "text" }, { id: "chess", name: "chess", type: "text", categoryId: "games" }];
    const categories = [{ id: "games", name: "Games" }];
    const menus = await managed({ channels, categories });
    assert.deepEqual(await menus.row(1, 0), [["Edit Channel", "Create Channel", "Delete Channel"],
        [{ action: "edit", id: "chess" }, { action: "create", id: "games" }, { action: "delete", id: "chess" }]]);
    // Nobody can delete this one, and it is in no category.
    assert.deepEqual(await menus.row(0, 0), [["Edit Channel", "Create Channel"], [{ action: "edit", id: "general" }, { action: "create", id: undefined }]]);
    assert.deepEqual(await menus.category(1), [["Create Channel", "Edit Category", "Delete Category"],
        [{ action: "create", id: "games" }, { action: "edit", id: "games" }, { action: "delete", id: "games" }]]);
    // The group of channels without a category is no category.
    assert.equal(menus.section({ section: 0 }).onContextMenuCapture, undefined);

    const member = await managed({ channels, categories, manage: undefined });
    assert.deepEqual(await member.row(1, 0), [[], []]);
    assert.equal(member.section({ section: 1 }).onContextMenuCapture, undefined);
});

test("mark unread is offered only when the host keeps read state", async () => {
    const { open, entries, includeServerMark } = fixture();
    const group = async (read, channel) => [(await open(read, [channel], 0)).item].flat();
    includeServerMark();
    const serverItems = async read => [...(await entries({ read })).values()].filter(item => /^mark-/.test(item.id));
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
