import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const [one, two, three] = ["1", "2", "3"].map(digit => digit.repeat(32));
const stored = { revision: 4, name: "Retro Games", description: "Classic games", direct: true };
const server = (hash, { change = true, manage = true } = {}) => ({
    name: stored.name, can: { manageCommunity: manage }, communityIcon: { version: 1, hash, change }
});
const file = (name = "photo.jpg", type = "image/jpeg", size = 1000) => ({ name, type, size });
const drawn = name => Buffer.from("png of " + name).toString("base64");

// The real settings window. A file "draws" as its own name, and `answers` are
// the results of changeIcon, one for each call.
async function open(answers = [], { directory = server(one), saveSettings, loaded = directory.communityIcon?.hash, settings } = {}) {
    const focused = [], sent = [], inputs = [], revoked = [], closed = [], order = [], hurried = [], drawings = [];
    let reloads = 0, onScreen = loaded;
    const ui = createRuntime({
        globals: {
            // Only the sides are read here. A picture that cannot be read has none.
            Image: class {
                set src({ name, sides = [640, 480], look }) {
                    [this.naturalWidth, this.naturalHeight] = sides;
                    void Promise.resolve(look).then(name === "broken.png" ? this.onerror : this.onload);
                }
            },
            URL: { createObjectURL: file => file, revokeObjectURL: ({ name }) => revoked.push(name) },
            document: { activeElement: null }, btoa, Uint8Array, String,
            createImageBitmap: async ({ name, wait }) => {
                await wait;
                if (name === "broken.png") throw new Error("Not a picture");
                return { name, width: 640, height: 480, close: () => drawings.push("closed") };
            },
            OffscreenCanvas: class {
                constructor(...size) { this.size = size; }
                getContext() { return { drawImage: ({ name }, ...place) => { this.name = name; drawings.push([...this.size, ...place]); } }; }
                async convertToBlob({ type }) {
                    assert.equal(type, "image/png");
                    const bytes = new TextEncoder().encode("png of " + this.name);
                    return { size: bytes.length, arrayBuffer: async () => bytes.buffer };
                }
            }
        },
        commit(tree, all) {
            for (const node of all(({ props }) => props.ref && !props.ref.current)) {
                node.props.ref.current = { focus: () => focused.push(node.props.className), click: () => order.push("picker") };
            }
        }
    });
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: () => null, openModal: (render, options) => Object.assign(modal, { render, options }),
        Modal: ({ children }) => children,
        CommunityIcon: ({ address }) => ({ type: "community-icon", props: { address, children: address ? onScreen : "initials" } }),
        useLoadedIcon: () => onScreen, loadIconNow: hash => hurried.push(hash)
    });
    const modal = {};
    const source = createSettingsSource({
        readSettings: async () => ({ ...stored, ...settings }),
        async saveSettings({ revision }) {
            order.push("text");
            return await saveSettings?.(order) ?? { state: "saved", revision: revision + 1 };
        },
        async changeIcon(from, data, id) {
            order.push("picture");
            sent.push({ from, data, id });
            const answer = await answers[sent.length - 1];
            if (answer instanceof Error) throw answer;
            return answer ?? { state: "saved", icon: data && two };
        }
    }, directory, () => { reloads++; }, "games.example/retro");
    openSettings(source);
    ui.render(() => modal.render({ onClose: () => closed.push(true) }), {});
    await ui.settle();
    const act = async run => { run(); await ui.settle(); };
    const picture = label => ui.all(({ props }) => props.role === "img" && props["aria-label"] === label)[0];
    return {
        ui, sent, inputs, revoked, closed, order, focused, hurried, drawings, act, picture, reloads: () => reloads,
        choose: chosen => act(() => ui.all(node => node.props.type === "file")[0].props.onChange({
            currentTarget: inputs[inputs.push({ files: [chosen], value: "C:\\photo" }) - 1]
        })),
        leave: () => act(() => ui.render(() => null, {})),
        press: label => act(() => (ui.find(label) ?? ui.button(label)).props.onClick()),
        rename: name => act(() => ui.find("Server name").props.onChange(name)),
        save: () => act(() => ui.all(node => node.type === "form")[0].props.onSubmit({ preventDefault() {} })),
        directory: (next, shown) => act(() => { onScreen = shown ?? onScreen; source.update(next); }),
        escape: () => act(() => modal.options.onCloseRequest()),
        bar: () => ui.find("Unsaved changes"),
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        theirs: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-theirs")[0]),
        // What the preview shows: the data of an image, or the community's own.
        shown() {
            const box = ui.all(({ props }) => props.className === "ic-settings-picture")[0];
            const [image] = ui.all(({ type }) => type === "img", box);
            return [box.props["aria-label"], image ? image.props.src.replace("data:image/png;base64,", "") : ui.text(box)];
        }
    };
}

test("a chosen picture is cut to its middle square, shown, and sent only with Save", async () => {
    const screen = await open();
    assert.deepEqual(screen.shown(), ["Current server icon", one]);
    await screen.press("Upload Image");
    assert.deepEqual(screen.order, ["picker"]);
    await screen.choose(file());
    assert.deepEqual(screen.drawings, [[480, 480, 80, 0, 480, 480, 0, 0, 480, 480], "closed"]);
    assert.deepEqual(screen.shown(), ["Preview of the new server icon", drawn("photo.jpg")]);
    assert.match(screen.status(), /ready\. Save your changes/);
    assert.ok(screen.bar());
    // It holds the window like any other change.
    await screen.escape();
    assert.deepEqual([screen.closed, screen.sent], [[], []]);
    await screen.press("Reset");
    assert.deepEqual(screen.shown(), ["Current server icon", one]);
    assert.equal(screen.bar(), undefined);
    assert.deepEqual(screen.sent, []);

    await screen.choose(file());
    await screen.save();
    assert.deepEqual(screen.sent.map(({ from, data }) => [from, data]), [[one, drawn("photo.jpg")]]);
    assert.deepEqual(screen.order, ["picker", "picture"]);
    assert.equal(screen.status(), "Saved.");
    assert.equal(screen.bar(), undefined);
    assert.deepEqual(screen.hurried, [two]);
});

test("the preview stays until the community's copy is there, also while the directory is old", async () => {
    const screen = await open();
    await screen.choose(file());
    await screen.save();
    assert.deepEqual(screen.shown(), ["Current server icon", drawn("photo.jpg")]);
    // The next change starts from the saved picture, not from the old directory.
    await screen.choose(file("next.png", "image/png"));
    await screen.save();
    assert.equal(screen.sent[1].from, two);
    assert.notEqual(screen.sent[1].id, screen.sent[0].id);
    await screen.directory(server(two), one);
    assert.deepEqual(screen.shown(), ["Current server icon", drawn("next.png")]);
    await screen.directory(server(two), two);
    assert.deepEqual(screen.shown(), ["Current server icon", two]);
    await screen.directory(server(three), three);
    assert.deepEqual(screen.shown(), ["Current server icon", three]);
});

test("removing is a change like another, and the focus does not get lost with its button", async () => {
    const screen = await open();
    await screen.press("Remove server icon");
    assert.deepEqual(screen.shown(), ["No server icon", "initials"]);
    assert.deepEqual(screen.focused, ["ic-settings-status"]);
    assert.match(screen.status(), /will be removed when you save/);
    assert.deepEqual(screen.sent, []);
    await screen.save();
    assert.deepEqual(screen.sent.map(({ from, data }) => [from, data]), [[one, null]]);
    assert.deepEqual(screen.shown(), ["No server icon", "initials"]);
    assert.equal(screen.ui.find("Remove server icon"), undefined);
});

test("files of another type, too large or damaged change nothing", async () => {
    const screen = await open();
    for (const [chosen, says] of [
        [file("a.svg", "image/svg+xml"), /Choose a PNG/], [file("a.png", ""), /Choose a PNG/],
        [file("big.png", "image/png", 20 * 1024 * 1024 + 1), /at most 20 MB/], [file("broken.png", "image/png"), /couldn’t be opened/]
    ]) {
        await screen.choose(chosen);
        assert.match(screen.status(), says);
        assert.equal(screen.bar(), undefined);
    }
    // The last choice counts, also if an earlier file takes longer.
    let ready;
    await screen.choose({ ...file("slow.png", "image/png"), wait: new Promise(resolve => { ready = resolve; }) });
    await screen.choose(file("quick.png", "image/png"));
    await screen.act(ready);
    assert.equal(screen.shown()[1], drawn("quick.png"));
});

test("a conflict shows the newer picture, keeps the draft and saves over it only when asked again", async () => {
    const screen = await open([{ state: "conflict" }]);
    await screen.choose(file());
    await screen.save();
    assert.match(screen.status(), /changed in the meantime\. Yours was not saved and is still here/);
    assert.equal(screen.reloads(), 1);
    await screen.directory(server(two), one);
    // Never the old picture under this heading.
    assert.equal(screen.picture("The newer server icon"), undefined);
    assert.deepEqual(screen.hurried, [two]);
    await screen.directory(server(two), two);
    assert.match(screen.theirs(), /The server icon was changed to:/);
    assert.equal(screen.ui.text(screen.picture("The newer server icon")), two);
    assert.deepEqual(screen.shown(), ["Preview of the new server icon", drawn("photo.jpg")]);
    await screen.save();
    assert.equal(screen.sent[1].from, two);
    assert.notEqual(screen.sent[1].id, screen.sent[0].id);
    assert.equal(screen.theirs(), "");
    await screen.press("Remove server icon");
    await screen.directory(server(null));
    assert.equal(screen.bar(), undefined, "Removing what somebody else removed is nothing to save");
});

test("an unclear answer is repeated exactly, also after the directory has the new picture", async () => {
    for (const answer of [new Error("offline"), { state: "indeterminate" }, { state: "unavailable" }]) {
        const screen = await open([answer, { state: "limited", seconds: 3 }, { state: "busy" }]);
        await screen.choose(file());
        await screen.save();
        assert.match(screen.status(), /Nothing is saved twice/);
        assert.equal(screen.reloads(), 1);
        // It was stored, and the notice came before any answer.
        await screen.directory(server(two), two);
        assert.equal(screen.theirs(), "", "One's own picture is nobody else's");
        for (let time = 0; time < 3; time++) await screen.save();
        assert.equal(screen.sent.length, 4);
        for (const again of screen.sent) assert.deepEqual(again, screen.sent[0]);
        assert.equal(screen.bar(), undefined);
    }
    const screen = await open([{ state: "indeterminate" }]);
    await screen.choose(file());
    await screen.save();
    await screen.choose(file("other.png", "image/png"));
    await screen.save();
    assert.notEqual(screen.sent[1].id, screen.sent[0].id);
    const undone = await open([{ state: "indeterminate" }]);
    await undone.choose(file());
    await undone.save();
    await undone.press("Reset");
    assert.match(undone.status(), /may have been saved/);
    assert.equal(undone.reloads(), 2);
});

test("each refusal says what to do and keeps the picture", async () => {
    const said = new Set();
    for (const [answer, says] of [
        [{ state: "large" }, /too large/], [{ state: "invalid" }, /couldn’t use this picture.*choose another/], [{ state: "limited", seconds: 7 }, /too often.*7 seconds/],
        [{ state: "busy" }, /working on other pictures/], [{ state: "unavailable" }, /can’t change its server icon right now/]
    ]) {
        const screen = await open([answer]);
        await screen.choose(file());
        await screen.save();
        assert.match(screen.status(), says);
        said.add(screen.status());
        assert.equal(screen.shown()[1], drawn("photo.jpg"));
        assert.ok(screen.bar());
    }
    assert.equal(said.size, 5);
});

test("the text is saved first, and a failure of one keeps only that draft", async () => {
    const both = await open();
    await both.rename("Arcade");
    await both.choose(file());
    await both.save();
    assert.deepEqual(both.order, ["text", "picture"]);
    assert.equal(both.status(), "Saved.");

    const pictureFails = await open([{ state: "large" }]);
    await pictureFails.rename("Arcade");
    await pictureFails.choose(file());
    await pictureFails.save();
    assert.match(pictureFails.status(), /too large.*Your other changes were saved\.$/);
    await pictureFails.save();
    assert.deepEqual(pictureFails.order, ["text", "picture", "picture"]);

    const textFails = await open([], { saveSettings: () => ({ state: "limited", seconds: 2 }) });
    await textFails.rename("Arcade");
    await textFails.choose(file());
    await textFails.save();
    assert.match(textFails.status(), /saving too often.*The new server icon was saved\.$/);
    await textFails.save();
    assert.deepEqual(textFails.order, ["text", "picture", "text"]);
});

test("losing the right closes the page, and only typed text keeps it open", async () => {
    const refused = await open([{ state: "denied" }]);
    await refused.choose(file());
    await refused.save();
    assert.deepEqual(refused.closed, [true]);

    const withdrawn = await open();
    await withdrawn.choose(file());
    await withdrawn.directory(server(one, { manage: false }));
    assert.match(withdrawn.ui.text(), /You can no longer change these settings/);
    assert.equal(withdrawn.ui.button("Upload Image"), undefined);
    assert.deepEqual(withdrawn.sent, []);

    const typed = await open();
    await typed.rename("Arcade");
    await typed.choose(file());
    await typed.directory(server(one, { manage: false }));
    assert.equal(typed.ui.find("Server name").props.value, "Arcade");
    assert.equal(typed.ui.button("Upload Image").props.disabled, true);
});

test("a host without a picture service offers no upload but still removes, and an older one shows nothing", async () => {
    const screen = await open([], { directory: server(one, { change: false }) });
    assert.equal(screen.ui.button("Upload Image").props.disabled, true);
    assert.match(screen.ui.text(), /host can’t take new pictures yet/);
    await screen.press("Remove server icon");
    await screen.save();
    assert.equal(screen.sent.length, 1);
    const old = await open([], { directory: { name: stored.name, can: { manageCommunity: true } } });
    assert.equal(old.ui.button("Upload Image"), undefined);
    assert.ok(old.ui.find("Server name"));
});

test("a picture that was put back after the save is shown, and the next save starts from it", async () => {
    for (const before of [one, null]) {
        const screen = await open([], { directory: server(before) });
        await screen.choose(file());
        await screen.save();
        await screen.directory(server(two), two);
        await screen.directory(server(before), before);
        assert.deepEqual(screen.shown(), before ? ["Current server icon", one] : ["No server icon", "initials"]);
        await screen.choose(file("next.png", "image/png"));
        assert.equal(screen.theirs(), "");
        await screen.save();
        assert.equal(screen.sent[1].from, before);
    }
    // The same after an unclear answer that a repeat has cleared up.
    const unclear = await open([{ state: "indeterminate" }]);
    await unclear.choose(file());
    await unclear.save();
    await unclear.directory(server(two), two);
    await unclear.directory(server(one), one);
    await unclear.save();
    assert.equal(unclear.status(), "Saved.");
    assert.deepEqual(unclear.shown(), ["Current server icon", one]);
    // It was put back before the directory was read, so only a conflict tells.
    const missed = await open([undefined, { state: "conflict" }]);
    await missed.choose(file());
    await missed.save();
    await missed.choose(file("next.png", "image/png"));
    await missed.save();
    assert.match(missed.theirs(), /was changed to:/);
    await missed.save();
    assert.deepEqual(missed.sent.map(({ from }) => from), [one, two, one]);
});

test("after an unclear answer another choice still warns of a newer picture", async () => {
    for (const late of [false, true]) {
        const screen = await open([{ state: "indeterminate" }]);
        await screen.choose(file());
        await screen.save();
        if (late) await screen.choose(file("other.png", "image/png"));
        await screen.directory(server(three), three);
        if (!late) await screen.choose(file("other.png", "image/png"));
        assert.match(screen.theirs(), /The server icon was changed to:/);
        assert.equal(screen.ui.text(screen.picture("The newer server icon")), three);
        await screen.save();
        assert.equal(screen.sent[1].from, three);
    }
});

test("a small file with huge sides is refused before it is unpacked", async () => {
    const screen = await open();
    await screen.choose({ ...file("vast.png", "image/png"), sides: [12_001, 10_000] });
    assert.match(screen.status(), /too many pixels\. Choose one of at most 120 megapixels/);
    assert.deepEqual([screen.drawings, screen.bar()], [[], undefined]);
    await screen.choose({ ...file("large.png", "image/png"), sides: [12_000, 10_000] });
    assert.equal(screen.shown()[1], drawn("large.png"));
    assert.deepEqual(screen.revoked, ["vast.png", "large.png"]);
    // The same file can be chosen again.
    assert.deepEqual(screen.inputs.map(({ value }) => value), ["", ""]);
});

test("a denied picture keeps the page open while typed text is unsaved, and both failures are told", async () => {
    const screen = await open([{ state: "denied" }], { saveSettings: () => ({ state: "limited", seconds: 2 }) });
    await screen.rename("Arcade");
    await screen.choose(file());
    await screen.save();
    assert.deepEqual(screen.closed, []);
    assert.equal(screen.ui.find("Server name").props.value, "Arcade");
    assert.match(screen.status(), /saving too often.*can no longer change the server icon/);
    // Also what was typed while the picture was on its way.
    const answer = Promise.withResolvers(), late = await open([answer.promise]);
    await late.choose(file());
    await late.save();
    await late.rename("Arcade");
    await late.act(() => answer.resolve({ state: "denied" }));
    assert.deepEqual(late.closed, []);
    assert.equal(late.ui.find("Server name").props.value, "Arcade");
});

test("no picture is sent once the text was refused or the session has ended", async () => {
    for (const state of ["denied", "unauthorized"]) {
        const screen = await open([], { saveSettings: () => ({ state }) });
        await screen.rename("Arcade");
        await screen.choose(file());
        await screen.save();
        assert.deepEqual(screen.order, ["text"]);
    }
});

test("a stored name that could not be saved today does not block a picture", async () => {
    const screen = await open([], { settings: { name: "Re\u202etro" } });
    await screen.choose(file());
    assert.equal(screen.ui.button("Save changes").props.disabled, false);
    await screen.save();
    assert.deepEqual(screen.order, ["picture"]);
});

test("a picture chosen during a save stays, and a slow one never comes back", async () => {
    const answer = Promise.withResolvers(), screen = await open([answer.promise]);
    await screen.choose(file());
    await screen.save();
    await screen.choose(file("next.png", "image/png"));
    await screen.act(() => answer.resolve({ state: "saved", icon: two }));
    assert.deepEqual([screen.shown()[1], screen.theirs()], [drawn("next.png"), ""]);
    await screen.save();
    assert.equal(screen.sent[1].from, two);

    const slow = () => {
        const wait = Promise.withResolvers();
        return [{ ...file("slow.png", "image/png"), wait: wait.promise }, wait.resolve];
    };
    const removed = await open(), [first, finish] = slow();
    await removed.choose(first);
    await removed.press("Remove server icon");
    await removed.act(finish);
    assert.equal(removed.shown()[0], "No server icon");
    const reset = await open(), [second, end] = slow();
    await reset.rename("Arcade");
    await reset.choose(second);
    await reset.press("Reset");
    await reset.act(end);
    assert.equal(reset.bar(), undefined);
    const look = Promise.withResolvers(), gone = await open();
    await gone.choose({ ...file("slow.png", "image/png"), look: look.promise });
    assert.match(gone.status(), /Preparing/);
    await gone.leave();
    await gone.act(look.resolve);
    assert.deepEqual([gone.revoked, gone.drawings], [["slow.png"], []], "Nothing is unpacked for a page that has gone");
});
