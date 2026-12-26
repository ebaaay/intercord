import assert from "node:assert/strict";
import test from "node:test";
import { createRuntime } from "./componentRuntime.mjs";
import { workspace } from "./escapeFixture.mjs";

const press = { key: "Escape" };

// The real editor and composer with the real shortcut. Only focus is modeled.
function edit(save) {
    const ui = createRuntime();
    const { InlineEdit } = ui.load("DiscordMessage.tsx", "InlineEdit", { 
        TextArea: "textarea", getIntlMessage: key => key, getUserSettingLazy: () => ({})
    });
    const view = workspace();
    const Row = () => null;
    ui.render(InlineEdit, {
        message: { id: "post", content: "Before" }, save,
        close: () => { view.events.push("cancel edit"); ui.render(Row, {}); }
    });
    return {
        ...view, ui,
        field: () => ui.all(({ type }) => type === "textarea")[0]?.props,
        async type(value) {
            this.field().onChange(value);
            await ui.settle();
        },
        async save() {
            ui.button("SAVE").props.onClick();
            await ui.settle();
        }
    };
}

test("Escape from another row or body cancels an idle edit and keeps the community open", async () => {
    for (const place of ["row", "body"]) {
        const view = edit(assert.fail);
        await view.type("Unsaved");
        const path = place === "row" ? [{}, view.page] : [view.body];
        if (place === "row") view.page.contains = () => true;
        assert.equal(view.escape(press, path), false);
        assert.deepEqual(view.events, ["cancel edit"]);
        view.escape(press, [view.body]);
        assert.deepEqual(view.events, ["cancel edit", "close", "focus"]);
    }
});

test("Escape does nothing while an edit saves, and cancels it after the save fails", async () => {
    const request = Promise.withResolvers();
    const view = edit(() => request.promise);
    await view.type("Unsaved");
    await view.save();
    // Disabling the field drops focus to body.
    assert.equal(view.field().disabled, true);
    for (let i = 0; i < 2; i++) assert.equal(view.escape(press, [view.body]), false);
    assert.deepEqual(view.events, []);

    request.reject(new Error("offline"));
    await view.ui.settle();
    assert.equal(view.field().value, "Unsaved");
    assert.equal(view.escape(press, [view.body]), false);
    assert.deepEqual(view.events, ["cancel edit"]);
});

test("Escape leaves the community again after an edit is saved", async () => {
    const view = edit(async () => {});
    await view.type("Saved");
    await view.save();
    view.events.length = 0;
    view.escape(press, [view.body]);
    assert.deepEqual(view.events, ["close", "focus"]);
});

test("Escape from a row cancels a pending reply and keeps the draft text", async () => {
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer", { ReplyBar: "bar" });
    const { events, escape, body } = workspace();
    let draft = { text: "Hello", reply: { id: "post", authorId: "guest", content: "Question" } };
    const show = () => ui.render(Composer, {
        room: { server: { members: [], canSend: true }, channel: { id: "general", name: "general", type: "text", canSend: true } },
        people: [], draft, send: assert.fail, sent: assert.fail,
        update(change) { draft = typeof change === "function" ? change(draft) : change; events.push("cancel reply"); }
    });
    show();
    await ui.settle();
    assert.equal(escape(press, [body]), false);
    assert.deepEqual(events, ["cancel reply"]);
    assert.equal(draft.reply, undefined);
    assert.equal(draft.text, "Hello");
    show();
    await ui.settle();
    escape(press, [body]);
    assert.deepEqual(events, ["cancel reply", "close", "focus"]);
});
