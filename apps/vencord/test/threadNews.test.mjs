import assert from "node:assert/strict";
import test from "node:test";

import { heard, listed, only } from "../plugin/threadNews.ts";
import { page, thread, threads } from "./threadsFixture.mjs";

test("marks come with notices, stay with their channel and go with a list that lacks the thread", () => {
    const none = new Map();
    const news = heard(none, { threads: [["thread-1", "general", "fmsg-2"], ["thread-2", "general"], ["thread-3", "crew"]] });
    assert.deepEqual([...news], [["thread-1", "general"], ["thread-2", "general"], ["thread-3", "crew"]]);
    assert.equal(heard(news, { threads: [["thread-1", "general", "fmsg-9"]] }), news, "Nothing changes without a new mark");
    assert.deepEqual([...listed(news, "general", ["thread-2", "thread-8"]).keys()], ["thread-2", "thread-3"]);
    assert.equal(listed(news, "general", ["thread-1", "thread-2"]), news);
    assert.deepEqual([...only(news, (_id, channel) => channel !== "crew").keys()], ["thread-1", "thread-2"]);
    assert.equal(heard(none, { threads: Array.from({ length: 300 }, (_, i) => ["thread-" + (i + 1), "general"]) }).size, 200);
});

test("the button and the row show what is new, the list is read again, and opening a thread takes the mark away", async () => {
    const view = threads({ answers: { read: page(thread(1)) } });
    let news = new Map([["thread-9", "crew"]]);
    const draw = async () => {
        view.render({ threadNews: news, readThreads: change => { news = change(news); } });
        await view.ui.settle();
    };
    await draw();
    await view.press("Threads");
    assert.ok(!view.ui.text().includes("Repairs"));
    view.lists.private = [thread(1), thread(2)];
    news = new Map([...news, ["thread-1", "general"]]);
    await draw();
    assert.ok(view.has("Threads (new messages)"));
    assert.match(view.ui.text(), /Repairs 1.*Repairs 2/, "An open list must be read again");
    assert.equal(view.ui.all(({ props }) => props["aria-label"] === "New messages").length, 1);
    view.ui.all(({ type, props }) => type === "button" && props.className === "ic-thread-row")[0].props.onClick();
    await view.ui.settle();
    assert.deepEqual([...news.keys()], ["thread-9"]);
});

test("a list without the marked thread takes the mark away", async () => {
    const view = threads();
    let news = new Map([["thread-1", "general"], ["thread-9", "crew"]]);
    view.render({ threadNews: news, readThreads: change => { news = change(news); } });
    await view.press("Threads (new messages)");
    assert.deepEqual([...news.keys()], ["thread-9"]);
});
