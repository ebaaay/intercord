import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { AutoModBlock } from "../plugin/autoModBlock.ts";
import { modules } from "./componentRuntime.mjs";

// Run only the local row. Capture the controls it gives the host without mounting Discord.
function fixture() {
    const source = readFileSync(new URL("../plugin/DiscordMessage.tsx", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
        fileName: "DiscordMessage.tsx",
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
    });
    // The row persists across permission changes; its child gets fresh state on remount.
    const rowState = [];
    let state;
    let editorState;
    const cleanups = [];
    let focuses = 0;
    const layout = [];
    let cursor;
    let menu;
    let row;
    let native;
    const stub = () => {};
    const host = {
        ...modules["./mentions"], AutoModBlock, getUserSettingLazy: stub, findByCodeLazy: stub, findComponentByCodeLazy: stub,
        findByPropsLazy: stub, findExportedComponentLazy: stub, IconUtils: { getDefaultAvatarURL: stub },
        getIntlMessage: key => key, authorColor: () => ({}), TextArea: "input", Button: "button",
        useRef(value) { return state[cursor++] ??= { current: value }; },
        useState(initial) {
            const index = cursor++;
            const owner = state;
            return [owner[index] ?? initial, value => { owner[index] = value; }];
        },
        useLayoutEffect(effect) { layout.push(effect); },
        escapeFirst: () => stub, useEndPoll: stub, iconRole: stub, useOnScreen: stub, openMessageMenu(event, handlers) { menu = handlers; }
    };
    const exports = {};
    const React = {
        createElement(type, props, ...children) {
            if (props?.onContextMenuCapture) row = props;
            if (props && "buttons" in props && "editor" in props) native = props;
            return { ...props, type, children };
        }
    };
    runInNewContext(outputText, { exports, React, require: () => host });

    function editor(element) {
        if (!element) {
            for (const cleanup of cleanups.splice(0)) cleanup?.();
            editorState = undefined;
            return;
        }
        const mounting = !editorState;
        state = editorState ??= [];
        cursor = 0;
        const [input, footer] = element.type(element).children;
        for (const setup of layout.splice(0)) {
            if (!mounting) continue;
            setup()?.(); // Exercise setup, cleanup and setup again on the same ref.
            cleanups.push(setup());
        }
        const save = footer.children.find(child => child?.children?.[0] === "SAVE");
        return { close: element.close, input, save };
    }

    return (actions, name = "general", commit = true) => {
        state = rowState;
        cursor = 0;
        row = native = menu = undefined;
        const message = { id: "post", authorId: "guest", content: "Example" };
        exports.DiscordMessage({ message, channel: { id: "1", name }, actions });
        const effects = layout.splice(0);
        if (!commit) return;
        row.ref.current = { querySelector: () => ({ focus: () => { focuses++; } }) };
        for (const effect of effects) effect();
        row.onContextMenuCapture({ target: { closest: () => null }, stopPropagation: stub });
        return { editor: editor(native.editor), toolbar: native.buttons?.handlers, menu, focuses };
    };
}

test("losing write access while editing restores copy controls and ends this edit", () => {
    const render = fixture();
    const actions = { edit: assert.fail, reply: assert.fail, remove: assert.fail };
    render(actions).menu.edit();
    render(undefined, "general", false); // An abandoned render must not cancel a committed edit.
    const editing = render(actions, "lobby");
    assert.ok(editing.editor);
    assert.equal(editing.menu, undefined);
    assert.equal(editing.toolbar, undefined);

    const readOnly = render(undefined, "lobby");
    assert.equal(readOnly.editor, undefined);
    for (const controls of [readOnly.menu, readOnly.toolbar]) {
        assert.ok(controls);
        assert.deepEqual(Object.keys(controls).filter(key => controls[key]).sort(), ["copy", "copyId"]);
    }

    const restored = render(actions, "lobby");
    assert.equal(restored.editor, undefined);
    restored.toolbar.edit();
    render(actions, "lobby").editor.close();
    assert.ok(render(actions, "lobby").menu.edit);
});

test("finishing an old save cannot close or steal focus from a new editor", async () => {
    for (const transition of ["rename", "replace", "retire"]) {
        const pending = Promise.withResolvers();
        const actions = { edit: () => pending.promise, reply: assert.fail, remove: assert.fail };
        const render = fixture();
        render(actions).menu.edit();
        render(actions).editor.input.onChange("First");
        const saved = render(actions).editor.save.onClick();
        assert.equal(render(actions).editor.input.disabled, true);
        if (transition !== "rename") render(undefined);
        if (transition === "replace") {
            render(actions).toolbar.edit();
            render(actions).editor.input.onChange("Second");
        }
        render(actions, "lobby");
        pending.resolve();
        await saved;
        const row = render(actions, "lobby");
        assert.equal(row.editor?.input.value, transition === "replace" ? "Second" : undefined);
        assert.equal(row.focuses, transition === "rename" ? 1 : 0);
    }
});

test("a refused edit keeps its text and announces the host message", async () => {
    const actions = { edit: async () => { throw new AutoModBlock("Use different words."); } };
    const render = fixture();
    render(actions).menu.edit();
    render(actions).editor.input.onChange("My draft");
    await render(actions).editor.save.onClick();
    assert.equal(render(actions).editor.input.value, "My draft");
    assert.equal(render(actions).editor.input.error, "Use different words.");
});

test("members edit only their own messages, and only a manager removes the messages of others", () => {
    const actions = { edit: assert.fail, remove: assert.fail, reply: assert.fail };
    const controls = more => {
        const { menu, toolbar } = fixture()({ ...actions, ...more });
        assert.deepEqual([menu.edit, menu.remove, menu.reply].map(Boolean),
            [toolbar.edit, toolbar.remove, toolbar.reply].map(Boolean));
        return [menu.edit, menu.remove, menu.reply].map(Boolean);
    };
    // The row's author is "guest".
    assert.deepEqual(controls({ self: "guest" }), [true, true, true]);
    assert.deepEqual(controls({ self: "m_other" }), [false, false, true]);
    assert.deepEqual(controls({ self: "m_other", removeOthers: true }), [false, true, true]);
    // Where a member may no longer post, their own messages stay theirs.
    assert.deepEqual(controls({ self: "guest", reply: undefined }), [true, true, false]);
});
