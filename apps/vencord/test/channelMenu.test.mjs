import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Capture the local virtualized row and the actual item supplied to the host menu.
function fixture() {
    let menu;
    const saves = [];
    const store = {
        get: async () => ({ seen: new Map([["general", "m1"]]) }),
        set: async (key, data) => saves.push(structuredClone(data))
    };
    const stub = () => {};
    const host = {
        findComponentByCodeLazy: stub, findExportedComponentLazy: stub, findCssClassesLazy: () => ({ modeUnreadImportant: "unread" }),
        findByCodeLazy: key => key.includes("GUILD_TEXT") ? channel => channel : stub,
        classes: (...names) => names.filter(Boolean).join(" "), getIntlMessageFromHash: key => key,
        useMemo: make => make(), useRef: stub, useState: value => [value], useLayoutEffect: stub,
        Menu: { MenuItem: "item" },
        ContextMenuApi: { openContextMenuLazy(event, load) { menu = load().then(render => render()); } }
    };
    const React = { createElement: (type, props, ...children) => ({ type, ...props, children }) };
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
    const list = load("GuildChannels.tsx", { "./ChannelMenu": menuModule, "./viewIds": load("viewIds.ts") });
    list.bindList(function () { return row => this.renderRow({ section: 0, row }); });
    async function open(read, channels, index) {
        const row = list.GuildChannels({ channels, read, selected: "general" })(index);
        row.onContextMenu({ preventDefault: stub, stopPropagation: stub });
        const [child] = (await menu).children;
        return { row, item: child.type(child) };
    }
    const { createReadTracker, observeReadTail } = load("readState.ts", { "@api/DataStore": store });
    return { createReadTracker, observeReadTail, open, saves };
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
