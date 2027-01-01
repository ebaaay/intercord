import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({ resolve: (name, context, next) => next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createPictures, MAX_KEPT } = await import("../plugin/expressionPictures.ts");
const { createEmojiList } = await import("../plugin/emojiList.ts");
hooks.deregister();

const settle = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };
const image = (data = "AAAA") => ({ type: "image/png", data });
const frog = { id: "1", name: "frog", animated: false }, toad = { id: "2", name: "toad", animated: false };
const src = "data:image/png;base64,AAAA";

// Each load waits until the test answers it.
function loader(gone) {
    const asked = [], pictures = createPictures(name => new Promise((answer, fail) => asked.push({ name, answer, fail })), gone);
    return { asked, pictures, use: id => pictures.use({ emoji: id }, () => {}) };
}

test("at most four pictures load at once, each only once, and a row that left loads nothing", async () => {
    const { asked, pictures, use } = loader();
    const leave = Array.from({ length: 7 }, (_, n) => use(String(n + 1)));
    use("1");
    assert.deepEqual(asked.map(({ name }) => name.emoji), ["1", "2", "3", "4"]);
    leave[4]();
    asked[0].answer(image());
    await settle();
    assert.deepEqual(asked.map(({ name }) => name.emoji), ["1", "2", "3", "4", "6"], "the fifth has scrolled away");
    assert.deepEqual(pictures.read({ emoji: "1" }), { state: "ready", src });
    assert.deepEqual(pictures.read({ emoji: "2" }), { state: "waiting" });
    leave[0]();
    use("1");
    await settle();
    assert.equal(asked.length, 5, "a picture that is here is not asked for again");
});

test("many pictures come in a pace that leaves room for the member's own requests", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const pictures = createPictures(async name => { asked.push(name.emoji); return image(); }), asked = [];
    for (let id = 1; id <= 60; id++) pictures.use({ emoji: String(id) }, () => {});
    await settle();
    const first = asked.length;
    assert.ok(first <= 8, `${first} at once`);
    for (let time = 0; time < 3000; time += 50) { t.mock.timers.tick(50); await settle(); }
    const rate = (asked.length - first) / 3;
    assert.ok(rate > 4 && rate < 8, `${rate} a second, of the 20 that a host allows`);
    for (let time = 0; time < 9000; time += 50) { t.mock.timers.tick(50); await settle(); }
    assert.deepEqual([asked.length, new Set(asked).size], [60, 60], "each once");
});

test("too many requests make all pictures wait, and none of them is missing or failed", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let gone = 0;
    const { asked, pictures, use } = loader(() => { gone++; });
    for (let id = 1; id <= 6; id++) use(String(id));
    asked[0].answer({ waitMs: 2000 });
    asked[1].answer(image());
    await settle();
    t.mock.timers.tick(1900);
    await settle();
    assert.equal(asked.length, 4, "nothing is asked before the time is over");
    assert.deepEqual(pictures.read({ emoji: "1" }), { state: "waiting" });
    t.mock.timers.tick(200);
    await settle();
    assert.deepEqual(asked.slice(4).map(({ name }) => name.emoji), ["1", "5"], "the one that was refused is the next");
    asked[4].answer(image());
    await settle();
    assert.deepEqual([pictures.read({ emoji: "1" }).state, gone], ["ready", 0]);
});

test("a wrong answer draws nothing, a failure is tried again, and a missing picture is not", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let gone = 0;
    const { asked, pictures, use } = loader(() => { gone++; });
    for (const id of ["1", "2", "3", "4"]) use(id);
    asked[0].answer("missing");
    asked[1].fail(new Error("offline"));
    asked[2].answer({ type: "image/svg+xml", data: "AAAA" });
    asked[3].answer(image('AAAA" onerror="x'));
    await settle();
    assert.deepEqual(["1", "2", "3", "4"].map(id => pictures.read({ emoji: id }).state), ["missing", "failed", "failed", "failed"]);
    assert.equal(gone, 1);
    t.mock.timers.tick(10_001);
    await settle();
    assert.deepEqual(asked.slice(4).map(({ name }) => name.emoji), ["2"]);
    asked[4].answer(image());
    await settle();
    assert.equal(pictures.read({ emoji: "2" }).state, "ready");
    pictures.broken({ emoji: "2" });
    assert.equal(pictures.read({ emoji: "2" }).state, "failed");
});

test("pictures that failed through a long outage are asked for again with the next look at the list, a wrong one is not", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let up = false;
    const asked = [], list = createEmojiList({
            expressions: async () => up ? { state: "list", emojis: [frog, toad] } : { state: "unclear" },
            expressionPicture: async ({ emoji }) => { asked.push(emoji); return emoji === "2" ? image("?") : up ? image() : undefined; }
        }, "9"), { pictures } = list.view();
    for (const id of ["1", "2"]) pictures.use({ emoji: id }, () => {});
    for (let minute = 0; minute < 10; minute++) { t.mock.timers.tick(60_000); await settle(); }
    assert.deepEqual([asked.filter(id => id === "1").length, pictures.read({ emoji: "1" }).state], [4, "failed"]);
    up = true;
    await list.refresh();
    await settle();
    assert.equal(pictures.read({ emoji: "1" }).state, "ready");
    assert.equal(asked.filter(id => id === "2").length, 1);
});

test("memory has a limit, what is shown stays, and everything goes with the view", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const large = image("A".repeat(349_524)), most = Math.floor(MAX_KEPT / (large.data.length + 22));
    const pictures = createPictures(async () => large), use = id => pictures.use({ emoji: String(id) }, () => {});
    use(1);
    await settle();
    for (let id = 2; id <= most + 1; id++) {
        use(id)();
        const leave = use(id);
        t.mock.timers.tick(200);
        await settle();
        leave();
    }
    const ready = Array.from({ length: most + 1 }, (_, n) => pictures.read({ emoji: String(n + 1) }).state === "ready");
    assert.equal(ready.filter(Boolean).length, most);
    assert.deepEqual([ready[0], ready[1]], [true, false], "the oldest that nothing shows gave way");

    const late = loader();
    late.use("1");
    late.pictures.stop();
    late.asked[0].answer(image());
    await settle();
    assert.equal(late.pictures.read({ emoji: "1" }).state, "waiting", "an answer after the end is dropped");
});

function host(...answers) {
    const asked = [], views = [];
    const list = createEmojiList({
        expressions: async action => { asked.push(action); return answers.length > 1 ? answers.shift() : answers[0]; }, expressionPicture: async () => undefined
    }, "9");
    list.subscribe(view => views.push(view));
    return { asked, views, list };
}
const listed = (...emojis) => ({ state: "list", emojis });

test("the list is read again after every change and a notice, and the same list draws nothing again", async () => {
    const { asked, views, list } = host(listed(frog), listed({ ...frog }), { state: "unclear" }, listed(frog, toad));
    await list.refresh();
    await list.refresh();
    assert.equal(views.length, 1);
    assert.deepEqual(await list.change({ action: "add", name: "toad", data: "AAAA" }), { state: "unclear" });
    assert.deepEqual(asked.map(({ action, guildId }) => action + guildId), ["list9", "list9", "add9", "list9"]);
    assert.equal(views[1].byId.get("2").name, "toad", "the unclear change had been made");
});

test("a notice during a read asks once more, a failed read is tried again, and nothing comes after the end", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { asked, views, list } = host(listed(frog), listed(toad), { state: "limited", seconds: 60 }, listed());
    await Promise.all([list.refresh(), list.refresh(), list.refresh()]);
    assert.equal(asked.length, 2);
    assert.deepEqual(views.map(view => view.list[0].name), ["toad"], "the older answer is not shown");
    assert.equal(await list.refresh(), false);
    t.mock.timers.tick(59_000);
    await settle();
    assert.equal(asked.length, 3, "not before the host allows it");
    t.mock.timers.tick(62_000);
    await settle();
    assert.equal(views.at(-1).list.length, 0);
    const before = asked.length, last = list.refresh();
    void list.refresh();
    list.stop();
    await last;
    assert.equal(asked.length, before + 1, "a notice from before the end asks nothing any more");
    assert.equal(views.length, 2);
});
