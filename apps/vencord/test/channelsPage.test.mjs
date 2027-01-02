import assert from "node:assert/strict";
import test from "node:test";

const { createRuntime } = await import("./componentRuntime.mjs");

const tag = { id: "bug", name: "Bug", required: false, restricted: false };
const forumConfig = { guidelines: "Be kind.", tags: [tag] };
const stored = (id, type, parent = null, more = {}) =>
    ({ id, name: id, type, parent, topic: null, slowmode: 0, forum: type === "forum" ? forumConfig : null, synced: !!parent, ...more });

// The settings window at the channels section, over a host in memory. A test can
// answer an action itself, or let the host do it.
async function open(target, answer, slow = false, rights = { manageChannels: true }, offers = {}) {
    const focused = [], reloads = [];
    const ui = createRuntime({ globals: { document: { hidden: false, activeElement: null, getElementById: id => ({ focus: () => focused.push(id) }) } } });
    const actions = [], closed = [];
    const host = [
        stored("general", "text"), stored("rules", "announcement"), stored("Games", "category"), stored("Work", "category"),
        stored("chess", "text", "Games", { topic: "Moves" }), stored("help", "forum", "Games", { slowmode: 7 }), stored("lobby", "voice", "Work"), ...target?.id === "Empty" ? [stored("Empty", "category")] : []
    ];
    const directory = (can = rights) => ({
        ...offers, name: "Retro", can, members: [], categories: host.filter(({ type }) => type === "category").map(({ id, name }) => ({ id, name })),
        channels: host.filter(({ type }) => type !== "category").map(({ id, name, type, parent }) => ({ id, name, type, ...parent && { categoryId: parent } }))
    });
    function perform(action) {
        const at = host.findIndex(({ id }) => id === action.id);
        if (action.action === "create") {
            host.push(stored("new", action.channel.type, action.channel.parent, { name: action.channel.name }));
            return { state: "saved", channel: "new" };
        }
        if (at < 0) return { state: "missing" };
        if (action.action === "delete") {
            host.splice(at, 1);
            for (const channel of host) if (channel.parent === action.id) channel.parent = null;
        } else if (action.action === "move") {
            const [channel] = host.splice(at, 1);
            channel.parent = action.to.parent;
            const above = host.findIndex(({ id }) => id === action.to.after);
            const first = host.findIndex(other => (other.type === "category") === (channel.type === "category") && other.parent === channel.parent);
            host.splice(above >= 0 ? above + 1 : first >= 0 ? first : host.length, 0, channel);
        } else {
            for (const [key, { from, to }] of Object.entries(action.changes)) {
                const place = key === "guidelines" || key === "tags" ? host[at].forum : host[at];
                if (JSON.stringify(place[key]) !== JSON.stringify(from)) return { state: "conflict" };
                if (place !== host[at]) host[at].forum = { ...place, [key]: to };
                else host[at] = { ...host[at], [key]: to };
            }
        }
        return { state: "saved", channel: action.id };
    }
    let modal;
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: ({ title, value, onChange }) => ({ type: "switch", props: { "aria-label": title, value, onChange } }),
        Modal: ({ children }) => children,
        openModal: (render, options) => { modal = { render, options }; }
    });
    const session = {
        readChannel: async id => {
            const found = host.find(channel => channel.id === id);
            return found && structuredClone(found);
        },
        readChannelPermissions: async id => ({ id, name: id, type: "text", parent: null, synced: false, rules: [], roles: [{ id: "everyone", permissions: "0" }], own: "0" }),
        async changeChannel(action, requestId) {
            actions.push({ ...JSON.parse(JSON.stringify(action)), requestId });
            const own = answer && await answer(actions.length, () => perform(actions.at(-1)));
            return own ?? perform(actions.at(-1));
        }
    };
    const source = createSettingsSource(session, directory(), () => { reloads.push(true); if (!slow) source.update(directory()); });
    openSettings(source, "channels", target);
    ui.render(() => modal.render({ onClose: () => closed.push(true) }), {});
    await ui.settle();
    const act = async run => { run(); await ui.settle(); };
    const input = label => ui.find(label).props;
    return {
        ui, actions, host, closed, focused, reloads, act, session,
        text: () => ui.text(),
        status: () => ui.text(ui.all(({ props }) => props.role === "status")[0]),
        press: label => act(() => (ui.find(label) ?? ui.button(label)).props.onClick()),
        type: (label, value) => act(() => input(label).onChange(value)),
        choose: (label, value) => act(() => ui.all(node => node.type === "select" &&
            (node.props["aria-label"] === label || ui.text(node).includes(label)))[0].props.onChange({ currentTarget: { value } })),
        value: label => ui.find(label)?.props.value,
        submit: () => act(() => ui.all(node => node.type === "form")[0].props.onSubmit({ preventDefault() {} })),
        saveButton: () => ui.all(node => node.type === "button" && node.props.type === "submit")[0],
        order: () => ui.all(node => node.type === "button" && node.props["aria-label"]?.startsWith("Edit ")).map(node => node.props["aria-label"].slice(5).split(",")[0]),
        disabled: label => ui.find(label).props["aria-disabled"],
        refresh: can => act(() => source.update(directory(can))),
        end: () => act(() => source.end()),
        escape: () => act(() => modal.options.onCloseRequest())
    };
}

test("the list shows channels under their categories and moves them one step", async () => {
    const page = await open();
    assert.deepEqual(page.order(), ["general", "rules", "Games", "chess", "help", "Work", "lobby"]);
    await page.press("Move help up");
    const { requestId, ...move } = page.actions[0];
    assert.match(requestId, /^[\w-]{36}$/);
    assert.deepEqual(move, { action: "move", id: "help", from: { parent: "Games", after: "chess" }, to: { parent: "Games", after: null } });
    assert.deepEqual(page.order().slice(3, 5), ["help", "chess"]);
    assert.equal(page.status(), "Moved help.");
    await page.press("Move Work up");
    assert.deepEqual(page.actions[1].to, { parent: null, after: null });
    await page.press("Move general down");
    assert.deepEqual([page.actions[2].from, page.actions[2].to], [{ parent: null, after: null }, { parent: null, after: "rules" }]);
    assert.deepEqual(page.order(), ["rules", "general", "Work", "lobby", "Games", "help", "chess"]);
    // The ends stay focusable, and do nothing.
    assert.equal(page.disabled("Move rules up"), true);
    await page.press("Move rules up");
    assert.equal(page.actions.length, 3);
});

test("a channel can go to another category, to its end, or to none", async () => {
    const page = await open();
    // Choosing is not moving: the arrow keys pass every category on their way.
    await page.choose("Category of chess", "Work");
    assert.deepEqual(page.actions, []);
    assert.equal(page.value("Category of chess"), "Work");
    assert.equal(page.ui.find("Category of chess").props.disabled, false);
    await page.choose("Category of chess", "Games");
    assert.equal(page.ui.find("Move chess to Games"), undefined);
    await page.choose("Category of chess", "Work");
    await page.press("Move chess to Work");
    assert.deepEqual(page.actions[0].to, { parent: "Work", after: "lobby" });
    assert.equal(page.status(), "Moved chess.");
    assert.equal(page.ui.find("Move chess to Work"), undefined);
    await page.choose("Category of chess", "");
    await page.press("Move chess to no category");
    assert.deepEqual([page.actions[1].from, page.actions[1].to], [{ parent: "Work", after: "lobby" }, { parent: null, after: "rules" }]);
    assert.deepEqual(page.order(), ["general", "rules", "chess", "Games", "help", "Work", "lobby"]);
});

test("the next move waits for the list that the last one made", async () => {
    const page = await open(undefined, undefined, true);
    await page.press("Move help up");
    // Worked out from the old list, this would name a place that is gone.
    assert.equal(page.disabled("Move general down"), true);
    await page.press("Move general down");
    await page.press("Move chess down");
    assert.equal(page.actions.length, 1);
    await page.refresh();
    assert.deepEqual(page.order().slice(3, 5), ["help", "chess"]);
    await page.press("Move chess up");
    assert.deepEqual(page.actions[1].from, { parent: "Games", after: "help" });
});

test("a move that someone else overtook is said and can be tried again", async () => {
    const page = await open(undefined, () => ({ state: "conflict" }));
    for (let n = 1; n <= 2; n++) {
        await page.press("Move help up");
        assert.match(page.status(), /Someone else moved or deleted something here first, so help was not moved/);
        assert.equal(page.actions.length, n);
    }
    assert.notEqual(page.actions[0].requestId, page.actions[1].requestId);
});

test("a change made elsewhere appears in the open list", async () => {
    const page = await open();
    page.host.push(stored("news", "text", "Work", { name: "News" }));
    await page.refresh();
    assert.ok(page.order().includes("News"));
    // Without the right, the window has nothing to offer any more.
    await page.refresh({ manageChannels: false });
    assert.match(page.text(), /no longer change these settings/);
});

test("creating asks for what each type needs, and returns to the list", async () => {
    const page = await open({ action: "create", id: "Games" });
    assert.equal(page.value("Category"), "Games");
    assert.equal(page.saveButton(), undefined);
    await page.type("Name", " Go ");
    await page.submit();
    const { requestId: _id, ...text } = page.actions[0];
    assert.deepEqual(text, { action: "create", channel: { name: "Go", type: "text", parent: "Games" } });
    assert.equal(page.status(), "Created Go.");
    assert.ok(page.order().includes("Go"));

    await page.press("Create channel or category");
    await page.type("Name", "Ideas");
    await page.choose("Announcement", "forum");
    await page.type("Post guidelines", " ");
    assert.equal(page.saveButton().props.disabled, true);
    await page.type("Post guidelines", "One idea each.");
    await page.press("Add tag");
    assert.equal(page.saveButton().props.disabled, true);
    assert.match(page.text(), /Every tag needs a name/);
    await page.type("Name of tag 2", "general");
    assert.match(page.text(), /Two tags have the same name/);
    await page.type("Name of tag 2", "Big");
    await page.submit();
    const { forum, parent } = page.actions[1].channel;
    assert.deepEqual([parent, forum.guidelines, forum.tags.map(({ name }) => name)], [null, "One idea each.", ["General", "Big"]]);

    await page.press("Create channel or category");
    await page.choose("Announcement", "category");
    await page.type("Name", "Later");
    assert.equal(page.ui.find("Category"), undefined);
    await page.submit();
    assert.deepEqual(page.actions[2].channel, { name: "Later", type: "category", parent: null });
});

for (const arrived of [true, false]) {
    test("a create with a lost answer that " + (arrived ? "arrived" : "never arrived") + " never makes two channels", async () => {
        const start = async () => {
            const page = await open({ action: "create" }, (count, perform) => {
                if (count > 1) return arrived ? { state: "saved", channel: "new" } : undefined;
                if (arrived) perform();
                return { state: "indeterminate" };
            });
            await page.type("Name", "Go");
            await page.submit();
            assert.match(page.status(), /Couldn’t confirm whether this was done/);
            return page;
        };
        const page = await start();
        // Another name would be another channel, so this one is settled first.
        assert.equal(page.ui.find("Name").props.readOnly, true);
        await page.escape();
        assert.deepEqual(page.closed, []);
        await page.submit();
        assert.deepEqual(page.actions[0], page.actions[1]);
        assert.equal(page.host.filter(({ name }) => name === "Go").length, 1);
        assert.equal(page.status(), "Created Go.");

        const reset = await start();
        await reset.press("Reset");
        assert.match(reset.status(), /Go may have been created\. This is what the community has now/);
        assert.equal(reset.actions.length, 1);
        assert.equal(reset.order().includes("Go"), arrived);
    });
}

test("nothing typed on the create page is lost, also while a channel is created", async () => {
    const guidelines = await open({ action: "create" });
    await guidelines.choose("Announcement", "forum");
    await guidelines.escape();
    assert.equal(guidelines.closed.length, 1);
    await guidelines.type("Post guidelines", "One idea each.");
    await guidelines.escape();
    assert.equal(guidelines.closed.length, 1);
    await guidelines.press("Reset");
    await guidelines.escape();
    assert.equal(guidelines.closed.length, 2);

    const waiting = Promise.withResolvers();
    const page = await open({ action: "create" }, (count, perform) => count === 1 ? waiting.promise.then(perform) : undefined);
    await page.type("Name", "one");
    await page.submit();
    await page.type("Name", "one two");
    await page.act(waiting.resolve);
    assert.match(page.status(), /Created one\. What you typed since is still here/);
    assert.equal(page.value("Name"), "one two");
    await page.submit();
    assert.equal(page.actions[1].channel.name, "one two");
    assert.notEqual(page.actions[1].requestId, page.actions[0].requestId);
});

test("a stage is offered only by a host that has them, and nobody can turn a channel into one", async () => {
    const types = page => page.ui.all(({ type }) => type === "option").map(({ props }) => props.value);
    assert.ok(!types(await open({ action: "create", id: null })).includes("stage"));
    const page = await open({ action: "create", id: null }, undefined, false, undefined, { stageChannels: { version: 1 } });
    assert.ok(types(page).includes("stage"));
    await page.choose("Announcement", "stage");
    await page.type("Name", "Hall");
    await page.submit();
    assert.deepEqual(page.actions[0].channel, { name: "Hall", type: "stage", parent: null });
    await page.press("Edit Hall, Stage");
    assert.match(page.text(), /Topic/);
    assert.doesNotMatch(page.text(), /Slowmode|Announcement channel/);
});

test("a private channel is made in one step and then asks who may see it", async () => {
    const without = await open({ action: "create" });
    assert.equal(without.ui.find("Private channel"), undefined);

    const page = await open({ action: "create", id: "Games" }, undefined, false, { manageChannels: true, managePermissions: true });
    await page.act(() => page.ui.find("Private channel").props.onChange(true));
    assert.doesNotMatch(page.text(), /gets the permissions of its category/);
    await page.escape();
    assert.deepEqual(page.closed, []);
    await page.type("Name", "Desk");
    await page.submit();
    assert.deepEqual(page.actions[0].channel, { name: "Desk", type: "text", parent: "Games", private: true });
    assert.match(page.status(), /Created Desk\. Choose who else can see it/);
    assert.match(page.text(), /Permissions of new/);
});

test("a community that is full says so", async () => {
    const page = await open({ action: "create" }, () => ({ state: "full" }));
    await page.type("Name", "Go");
    await page.submit();
    assert.match(page.status(), /The community is full\. It holds 200 channels/);
    assert.equal(page.value("Name"), "Go");
});

test("the keyboard continues on the page that opens, and in the list where it was", async () => {
    const page = await open();
    assert.deepEqual(page.focused, []);
    await page.press("Edit chess, Text");
    await page.press("Back to all channels");
    assert.deepEqual(page.focused, ["ic-channel-back", "ic-channel-edit-chess"]);
});

test("an editor says when its channel is gone, and in which category it is now", async () => {
    const page = await open({ action: "edit", id: "chess" });
    assert.match(page.text(), /In the category Games/);
    page.host.find(({ id }) => id === "chess").parent = "Work";
    await page.refresh();
    assert.match(page.text(), /In the category Work/);
    assert.doesNotMatch(page.text(), /was deleted, or you can no longer see it/);
    page.host.splice(page.host.findIndex(({ id }) => id === "chess"), 1);
    await page.refresh();
    assert.match(page.text(), /was deleted, or you can no longer see it/);
});

test("only who may announce can open an announcement channel to everyone", async () => {
    const page = await open({ action: "edit", id: "rules" }, () => ({ state: "denied" }));
    await page.act(() => page.ui.find("Announcement channel").props.onChange(false));
    await page.submit();
    assert.match(page.status(), /only be opened to everyone by who may manage messages/);
    // The rest can still be changed.
    assert.equal(page.ui.find("Name").props.readOnly, false);
});

test("an answer that comes after the window has closed changes nothing", async () => {
    for (const [target, start] of [
        [{ action: "edit", id: "chess" }, page => page.type("Name", "Go").then(page.submit)],
        [{ action: "create" }, page => page.type("Name", "Go").then(page.submit)],
        [{ action: "delete", id: "chess" }, page => page.press("Delete channel")],
        [undefined, page => page.press("Move help up")]
    ]) {
        const waiting = Promise.withResolvers();
        const page = await open(target, () => waiting.promise);
        await start(page);
        page.ui.render(() => null, {});
        await page.act(() => waiting.resolve({ state: "saved", channel: "chess" }));
        assert.deepEqual(page.reloads, [], target?.action);
    }
});

test("a category that someone deletes meanwhile is not used", async () => {
    const page = await open({ action: "create", id: "Games" });
    await page.type("Name", "Go");
    page.host.splice(page.host.findIndex(({ id }) => id === "Games"), 1);
    await page.refresh();
    assert.match(page.text(), /This category is gone/);
    await page.submit();
    assert.equal(page.actions.length, 0);
    await page.choose("No category", "Work");
    await page.submit();
    assert.equal(page.actions[0].channel.parent, "Work");
});

test("editing sends each changed value with the one it replaces", async () => {
    const page = await open({ action: "edit", id: "help" });
    assert.deepEqual([page.value("Name"), page.value("Topic"), page.value("Post guidelines")], ["help", "", "Be kind."]);
    // A slowmode that is not in the list is shown as it is.
    assert.match(page.text(), /7 seconds/);
    await page.type("Name", "Questions ");
    await page.choose("6 hours", "30");
    await page.type("Name of tag 1", "Defect");
    await page.submit();
    assert.deepEqual(page.actions[0].changes, {
        name: { from: "help", to: "Questions" }, slowmode: { from: 7, to: 30 }, tags: { from: [tag], to: [{ ...tag, name: "Defect" }] }
    });
    assert.equal(page.status(), "Saved.");
    assert.equal(page.saveButton(), undefined);
    assert.equal(page.value("Name"), "Questions");
});

test("a text channel can become an announcement channel, but not general", async () => {
    const page = await open({ action: "edit", id: "chess" });
    await page.type("Announcement channel", true);
    await page.type("Topic", "");
    await page.submit();
    assert.deepEqual(page.actions[0].changes, { type: { from: "text", to: "announcement" }, topic: { from: "Moves", to: null } });
    const general = await open({ action: "edit", id: "general" });
    assert.equal(general.ui.find("Announcement channel"), undefined);
    assert.match(general.text(), /cannot be deleted/);
    assert.equal(general.ui.button("Delete channel"), undefined);
});

test("my change and somebody else's change of another value are both kept", async () => {
    const page = await open({ action: "edit", id: "chess" });
    await page.type("Name", "Chess club");
    Object.assign(page.host.find(({ id }) => id === "chess"), { topic: "New topic" });
    await page.submit();
    assert.equal(page.status(), "Saved.");
    const { name, topic } = page.host.find(({ id }) => id === "chess");
    assert.deepEqual([name, topic], ["Chess club", "New topic"]);
});

test("the same value changed by both is reported, with my edits kept", async () => {
    const page = await open({ action: "edit", id: "chess" });
    await page.type("Name", "Mine");
    Object.assign(page.host.find(({ id }) => id === "chess"), { name: "Theirs", topic: "New topic" });
    await page.submit();
    assert.match(page.status(), /Someone else changed the same setting first\. Your changes were not saved and are still here/);
    assert.deepEqual([page.value("Name"), page.value("Topic")], ["Mine", "New topic"]);
    assert.match(page.text(), /Someone else changed this to: Theirs/);
    assert.equal(page.text().match(/Someone else changed this to/g).length, 1);
    await page.submit();
    assert.deepEqual(page.actions[1].changes, { name: { from: "Theirs", to: "Mine" } });
    assert.equal(page.status(), "Saved.");
});

test("the other person's topic is shown beside mine", async () => {
    const page = await open({ action: "edit", id: "chess" });
    await page.type("Topic", "Mine");
    page.host.find(({ id }) => id === "chess").topic = "Theirs";
    await page.submit();
    assert.match(page.text(), /Someone else changed this to: Theirs/);
    assert.equal(page.value("Topic"), "Mine");
});

test("text typed while a save runs is kept", async () => {
    const waiting = Promise.withResolvers();
    const page = await open({ action: "edit", id: "chess" }, (count, perform) => count === 1 ? waiting.promise.then(perform) : undefined);
    await page.type("Name", "Go");
    await page.submit();
    await page.type("Name", "Go ");
    await page.type("Topic", "Typed meanwhile ");
    await page.submit();
    assert.equal(page.actions.length, 1);
    await page.act(waiting.resolve);
    assert.deepEqual([page.value("Name"), page.value("Topic")], ["Go ", "Typed meanwhile "]);
    await page.submit();
    assert.deepEqual(page.actions[1].changes, { topic: { from: "Moves", to: "Typed meanwhile" } });
});

test("after a lost answer, my own save is never taken for somebody else's", async () => {
    const lost = (count, perform) => { if (count === 1) { perform(); return { state: "indeterminate" }; } };
    const page = await open({ action: "edit", id: "chess" }, lost);
    await page.type("Name", "Go");
    await page.submit();
    assert.match(page.status(), /Couldn’t confirm/);
    await page.type("Name", "Go club");
    await page.submit();
    assert.deepEqual(page.actions[1].changes, { name: { from: "Go", to: "Go club" } });
    assert.equal(page.status(), "Saved.");

    const undone = await open({ action: "edit", id: "chess" }, lost);
    await undone.type("Name", "Go");
    await undone.submit();
    await undone.press("Reset");
    assert.equal(undone.value("Name"), "Go");
    assert.match(undone.status(), /This is what the community has now/);

    const same = await open({ action: "edit", id: "chess" }, (count, perform) => { perform(); return count === 1 ? { state: "indeterminate" } : { state: "saved", channel: "chess" }; });
    await same.type("Name", "Go");
    await same.submit();
    await same.submit();
    assert.equal(same.actions[0].requestId, same.actions[1].requestId);
});

test("after a lost answer, somebody else's change is neither undone nor called mine", async () => {
    for (const arrived of [true, false]) {
        const lost = (count, perform) => {
            if (count > 1) return;
            if (arrived) perform();
            return { state: "indeterminate" };
        };
        const start = arrived ? "Go" : "chess";
        const chess = page => page.host.find(({ id }) => id === "chess");
        // Another value: both are kept.
        const page = await open({ action: "edit", id: "chess" }, lost);
        await page.type("Name", "Go");
        await page.submit();
        chess(page).topic = "Theirs";
        await page.type("Name", "Go club");
        await page.submit();
        assert.deepEqual(page.actions[1].changes, { name: { from: start, to: "Go club" } });
        assert.equal(page.status(), "Saved.");
        assert.deepEqual([page.value("Name"), page.value("Topic"), chess(page).topic], ["Go club", "Theirs", "Theirs"]);
        await page.escape();
        assert.equal(page.closed.length, 1);

        // The same value: the host refuses, and nothing is overwritten.
        const both = await open({ action: "edit", id: "chess" }, lost);
        await both.type("Name", "Go");
        await both.submit();
        Object.assign(chess(both), { name: "Theirs", topic: "Theirs too" });
        await both.type("Name", "Mine");
        await both.submit();
        assert.equal(chess(both).name, "Theirs");
        assert.match(both.status(), /Someone else changed the same setting first/);
        assert.deepEqual([both.value("Name"), both.value("Topic")], ["Mine", "Theirs too"]);
    }
});

test("the old value after a lost answer still counts as unsaved", async () => {
    for (const arrived of [true, false]) {
        const page = await open({ action: "edit", id: "chess" }, (count, perform) => {
            if (count > 1) return;
            if (arrived) perform();
            return { state: "indeterminate" };
        });
        await page.type("Name", "Go");
        await page.submit();
        await page.type("Name", "chess");
        await page.escape();
        assert.deepEqual(page.closed, []);
        await page.submit();
        assert.deepEqual(page.actions.slice(1).map(({ changes }) => changes), arrived ? [{ name: { from: "Go", to: "chess" } }] : []);
        assert.match(page.status(), arrived ? /^Saved\.$/ : /This is what the community has now/);
        assert.equal(page.host.find(({ id }) => id === "chess").name, "chess");
        await page.escape();
        assert.equal(page.closed.length, 1);
    }
});

test("the list holds the window while it moves something, until the visit ends", async () => {
    const page = await open(undefined, () => new Promise(() => {}));
    await page.press("Move help up");
    await page.escape();
    assert.deepEqual(page.closed, []);
    // The visit ends. Only that stops the wait for an answer that never comes.
    await page.end();
    await page.escape();
    assert.equal(page.closed.length, 1);
});

test("unsaved changes hold the way back, the delete button and Escape", async () => {
    const page = await open({ action: "edit", id: "chess" });
    await page.type("Name", "Go");
    for (const leave of [() => page.press("Back to all channels"), () => page.press("Delete channel"), page.escape]) {
        await leave();
        assert.equal(page.value("Name"), "Go");
        assert.match(page.text(), /Save or reset your changes first/);
    }
    assert.deepEqual(page.closed, []);
    await page.press("Reset");
    await page.press("Back to all channels");
    assert.ok(page.order().length);
});

test("deleting says what is lost, asks, and names the channel that was seen", async () => {
    for (const [id, loss] of [
        ["chess", /Nobody will be able to read its messages and files again/], ["help", /read its posts and replies again/],
        ["lobby", /Everyone in it is disconnected/], ["Games", /2 channels in it will stay, without a category, and with the same permissions/],
        ["Work", /The channel in it will stay.*So will any that you can’t see/], ["Empty", /You see no channel in it\. If there are any, they stay/]
    ]) {
        const page = await open({ action: "delete", id });
        assert.match(page.text(), loss);
        assert.match(page.text(), /This cannot be undone/);
        assert.deepEqual(page.actions, []);
        await page.press("Cancel");
        assert.ok(page.order().includes(id));
        assert.deepEqual(page.actions, []);
    }
    const page = await open({ action: "delete", id: "Games" });
    await page.press("Delete category");
    assert.deepEqual([page.actions[0].id, page.actions[0].name], ["Games", "Games"]);
    assert.equal(page.status(), "Deleted Games.");
    assert.deepEqual(page.order(), ["general", "rules", "chess", "help", "Work", "lobby"]);
});

test("a channel that was renamed or deleted meanwhile is not deleted unseen", async () => {
    const page = await open({ action: "delete", id: "chess" }, () => ({ state: "conflict" }));
    page.host.find(({ id }) => id === "chess").name = "Finals";
    // The directory knows the new name already. The person has not confirmed it.
    await page.refresh();
    await page.press("Delete channel");
    assert.equal(page.actions[0].name, "chess");
    assert.match(page.status(), /Someone else renamed this first, so nothing was deleted/);
    assert.match(page.text(), /Delete channel Finals\?/);
    const gone = await open({ action: "delete", id: "nowhere" });
    assert.match(gone.status(), /gone already/);
    assert.equal(gone.ui.button("Delete channel"), undefined);
});

test("a lost right keeps the text, and too many changes name the wait", async () => {
    const denied = await open({ action: "edit", id: "chess" }, () => ({ state: "denied" }));
    await denied.type("Name", "Go");
    await denied.submit();
    assert.match(denied.status(), /no longer change channels/);
    await denied.refresh({ manageChannels: false });
    assert.equal(denied.value("Name"), "Go");
    await denied.escape();
    assert.equal(denied.closed.length, 1);
    const limited = await open({ action: "edit", id: "chess" }, () => ({ state: "limited", seconds: 4 }));
    await limited.type("Name", "Go");
    await limited.submit();
    assert.match(limited.status(), /Try again in 4 seconds/);
    assert.equal(limited.value("Name"), "Go");
});
