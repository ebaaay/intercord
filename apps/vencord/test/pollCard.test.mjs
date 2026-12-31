import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";

const now = Date.parse("2026-12-01T12:00:00.000Z"), HOUR = 3_600_000;
const answer = (id, count = 0, me = false, more = {}) => ({ id, text: "Answer " + id, count, me, ...more });
const message = { id: "msg-1", authorId: "m_a", content: "Which **one**?", createdAt: "2026-12-01T12:00:00.000Z" };

// The card as the last item of a list with one message, on a clock that the test moves.
function card({ answers = [answer(1), answer(2), answer(3)], hours = 24, allowed = true, clickable = "button", ...more } = {}) {
    const dom = createDom(), timers = [], toasts = [], votes = [];
    class FakeDate extends Date { static now() { return view.now; } }
    const ui = createRuntime({ commit: dom.commit, globals: {
        document: dom.document, Date: FakeDate, clearTimeout: id => { timers[id - 1] = undefined; },
        setTimeout: (run, wait) => timers.push({ run, at: view.now + wait })
    } });
    const { PollCard } = ui.load("PollCard.tsx", "PollCard", {
        Clickable: clickable, Emoji: ({ emojiName }) => ui.element("img", { "data-name": emojiName }), findExportedComponentLazy: () => "svg",
        discordText: (_hash, english) => english, showToast: ({ text }) => toasts.push(text)
    });
    const List = ({ poll, polling }) => ui.element("ol", {}, ui.element("li", {},
        ui.element("div", { role: "article", tabIndex: 0 }), ui.element(PollCard, { id: "ic-poll-msg-1", message, poll, polling })));
    const view = {
        ui, dom, toasts, votes, now, allowed,
        poll: { question: message.content, answers, multiple: false, endsAt: new Date(now + hours * HOUR).toISOString(), ended: false, voters: 0, ...more },
        render(change) {
            view.poll = { ...view.poll, ...change };
            const polling = { allowed: view.allowed, vote: (_message, choice) => {
                const { promise, resolve, reject } = Promise.withResolvers();
                votes.push({ choice: Array.from(choice), resolve, reject });
                return promise;
            } };
            ui.render(List, { poll: view.poll, polling });
        },
        // Runs what is due, as a browser does.
        async pass(ms) {
            for (const end = view.now + ms; ;) {
                const at = timers.reduce((best, timer, i) => timer && timer.at <= end && (best < 0 || timer.at < timers[best].at) ? i : best, -1);
                if (at < 0) { view.now = end; break; }
                const [timer] = timers.splice(at, 1, undefined);
                view.now = Math.max(view.now, timer.at);
                timer.run();
                await ui.settle();
            }
        },
        all: role => dom.body.querySelectorAll(`[role="${role}"]`),
        text: selector => dom.body.querySelectorAll(selector).map(node => ui.text(ui.all(({ props }) => props === node.props)[0])),
        button: label => ui.button(label),
        focused: () => dom.focused === dom.body ? "page" : dom.focused.getAttribute("role") ?? ui.text(ui.all(({ props }) => props === dom.focused.props)[0]).trim()
    };
    view.render();
    return view;
}

test("one answer is chosen, sent and shown with the share of each", async () => {
    const view = card();
    assert.equal(view.text("#ic-poll-msg-1")[0], "Which **one**?");
    assert.equal(view.all("radiogroup")[0].getAttribute("aria-label"), "Poll options");
    assert.deepEqual(view.text(".ic-poll-votes"), [], "nothing is counted before the vote");
    assert.equal(view.button("Vote").props["aria-disabled"], true);
    view.button("Vote").props.onClick({ detail: 1 });
    assert.equal(view.votes.length, 0);
    const checked = () => view.all("radio").map(node => node.getAttribute("aria-checked") === "true");
    view.all("radio")[0].props.onClick();
    await view.ui.settle();
    view.all("radio")[1].props.onClick();
    await view.ui.settle();
    assert.deepEqual(checked(), [false, true, false], "the second choice replaces the first");
    view.dom.body.querySelectorAll("button").find(node => view.ui.text(view.ui.all(({ props }) => props === node.props)[0]) === "Vote").focus();
    view.button("Vote").props.onClick({ detail: 1 });
    await view.ui.settle();
    view.button("Vote").props.onClick({ detail: 1 });
    view.all("radio")[2].props.onClick();
    await view.ui.settle();
    assert.deepEqual([view.votes.map(({ choice }) => choice), checked()], [[[2]], [false, true, false]], "one vote at a time");
    view.votes[0].resolve();
    view.render({ answers: [answer(1), answer(2, 1, true), answer(3, 2)], voters: 3 });
    await view.ui.settle();
    assert.deepEqual(view.text(".ic-poll-votes"), ["0 votes 0%", "1 vote 33%", "2 votes 67%"]);
    assert.equal(view.focused(), "Remove Vote", "the focus stays on the button");
    assert.equal(view.text('[role="status"]')[0], "You have voted");
    assert.equal(view.all("radio").length, 0);
    assert.equal(view.dom.body.querySelectorAll(".ic-poll-winner").length, 0, "nobody has won yet");

    view.button("Remove Vote").props.onClick({ detail: 1 });
    await view.ui.settle();
    assert.deepEqual(view.votes[1].choice, []);
    view.votes[1].resolve();
    view.render({ answers: [answer(1), answer(2), answer(3, 2)], voters: 2 });
    await view.ui.settle();
    assert.equal(view.focused(), "radio", "back at the first answer");
});

test("the second click of a double click and a held Enter leave a quick vote alone", async () => {
    const view = card();
    view.all("radio")[0].props.onClick();
    await view.ui.settle();
    view.button("Vote").props.onClick({ detail: 1 });
    view.votes[0].resolve();
    view.render({ answers: [answer(1, 1, true), answer(2), answer(3)], voters: 1 });
    await view.ui.settle();
    const { onClick, onKeyDown } = view.button("Remove Vote").props;
    onClick({ detail: 2 });
    const prevented = repeat => { let count = 0; onKeyDown({ key: "Enter", repeat, preventDefault: () => count++ }); return count; };
    assert.deepEqual([view.votes.length, prevented(false), prevented(true)], [1, 0, 1]);
    // The keyboard and screen readers click without a count.
    onClick({ detail: 0 });
    assert.deepEqual(view.votes[1].choice, []);
});

test("several answers are checkboxes, and results can be looked at before the vote", async () => {
    const view = card({ multiple: true, answers: [answer(1, 2), answer(2, 1)], voters: 2 });
    assert.equal(view.all("group")[0].getAttribute("aria-label"), "Poll options");
    for (const box of view.all("checkbox").toReversed()) {
        box.props.onClick();
        await view.ui.settle();
    }
    view.button("Vote").props.onClick({ detail: 1 });
    assert.deepEqual(view.votes[0].choice.toSorted(), [1, 2]);
    view.votes[0].reject(new Error("lost answer"));
    await view.ui.settle();
    assert.match(view.toasts[0], /Couldn’t confirm your vote/);
    assert.deepEqual(view.all("checkbox").map(box => box.getAttribute("aria-checked")), ["true", "true"], "the choice stays");

    const look = view.button("Show results");
    view.dom.body.querySelector(".ic-poll-look").focus();
    look.props.onClick();
    await view.ui.settle();
    assert.deepEqual(view.text(".ic-poll-votes"), ["2 votes 67%", "1 vote 33%"]);
    assert.equal(view.focused(), "Go back to vote");
    view.button("Go back to vote").props.onClick();
    await view.ui.settle();
    assert.equal(view.focused(), "checkbox");
    assert.deepEqual(view.text(".ic-poll-votes"), []);
});

test("arrow keys move between the answers, and only one is a Tab stop", async () => {
    const view = card({ clickable: "div" }), group = view.all("radiogroup")[0];
    const stops = () => view.all("radio").map(node => node.hasAttribute("data-stop"));
    assert.deepEqual(stops(), [true, false, false]);
    const press = key => {
        const seen = [];
        group.props.onKeyDown({ key, currentTarget: group, preventDefault: () => seen.push("prevented"), stopPropagation: () => seen.push("stopped") });
        return [seen.length, view.all("radio").findIndex(node => node === view.dom.focused)];
    };
    view.all("radio")[0].focus();
    assert.deepEqual([press("ArrowUp"), press("ArrowDown"), press("ArrowDown"), press("Home")], [[2, 2], [2, 0], [2, 1], [0, 1]]);
    view.all("radio")[1].props.onClick();
    await view.ui.settle();
    assert.deepEqual(stops(), [false, true, false]);
    const { limitTabStops } = view.ui.load("rowFocus.ts", "limitTabStops");
    for (const node of view.all("radio")) node.tabIndex = node.hasAttribute("data-stop") ? 0 : -1;
    limitTabStops(view.dom.body.querySelector("ol"));
    assert.deepEqual(view.all("radio").map(node => node.tabIndex), [-1, 0, -1], "also after the list has set its stops");
});

test("the poll closes by the clock, keeps the focus nearby and names all winners", async () => {
    const view = card({ hours: 3, answers: [answer(1, 2), answer(2, 2), answer(3)], voters: 4 });
    const note = () => view.text(".ic-poll-note").at(-1);
    assert.match(note(), /4 votes.*3h left/);
    await view.pass(HOUR + 60_000);
    assert.match(note(), /119m left/);
    view.all("radio")[2].props.onClick();
    await view.ui.settle();
    view.all("radio")[2].focus();
    await view.pass(2 * HOUR);
    assert.match(note(), /Poll closed/);
    assert.equal(view.focused(), "article");
    assert.equal(view.button("Vote"), undefined);
    assert.deepEqual(view.text(".ic-poll-winner").map(text => /Answer \d/.exec(text)[0] + (/Winning/.test(text) ? "!" : "")), ["Answer 1!", "Answer 2!"]);
});

test("a vote from another device and new counts keep the focus, and focus elsewhere is left alone", async () => {
    const view = card();
    view.all("radio")[1].props.onClick();
    await view.ui.settle();
    view.all("radio")[1].focus();
    view.render({ answers: [answer(1, 5), answer(2), answer(3)], voters: 5 });
    assert.equal(view.focused(), "radio");
    view.render({ answers: [answer(1, 5), answer(2, 1, true), answer(3)], voters: 6 });
    await view.ui.settle();
    assert.equal(view.focused(), "Remove Vote");
    view.render({ answers: [answer(1, 5), answer(2), answer(3)], voters: 5 });
    await view.ui.settle();
    assert.equal(view.all("radio").some(node => node.getAttribute("aria-checked") === "true"), false, "an old choice is not offered again");
    view.dom.body.querySelector('[role="article"]').focus();
    view.dom.focused.ownerDocument.activeElement = view.dom.body;
    view.render({ ended: true });
    await view.ui.settle();
    assert.equal(view.focused(), "page");
});

test("someone who is timed out sees the poll and cannot vote, and refusals say why", async () => {
    const view = card({ allowed: false });
    view.all("radio")[0].props.onClick();
    await view.ui.settle();
    assert.deepEqual(view.all("radio").map(node => [node.getAttribute("aria-checked") === "true", node.getAttribute("aria-disabled")]), Array(3).fill([false, "true"]));
    view.render({ answers: [answer(1, 1, true), answer(2), answer(3)], voters: 1 });
    view.button("Remove Vote").props.onClick({ detail: 1 });
    assert.equal(view.votes.length, 0);
    view.allowed = true;
    view.render();
    view.button("Remove Vote").props.onClick({ detail: 1 });
    view.votes[0].reject(new Error("Error invoking remote method: Unexpected HTTP status 403"));
    await view.ui.settle();
    assert.equal(view.toasts[0], "You can’t vote in this poll right now.");
});

test("the card asks the question, and a row, a quote and a preview never read it as markup or a mention", () => {
    const question = "Is <@11> **right**?", poll = { question, answers: [answer(1)], multiple: false, endsAt: message.createdAt, ended: true, voters: 0 };
    const names = { members: new Map([["11", { id: "m_a", name: "Ann" }]]), roles: new Map() };
    const asked = { ...message, content: question, poll }, plain = { ...asked, poll: undefined };
    const draw = (shown, preview) => {
        const records = [], ui = createRuntime();
        const { NativeMessage, DiscordMessage } = ui.load("DiscordMessage.tsx", "NativeMessage, DiscordMessage", {
            ChatMessage: ({ message, intercord }) => { records.push([message, intercord]); return [intercord.reply, intercord.buttons]; },
            getUserSettingLazy: () => ({ useSetting: () => false }), findByPropsLazy: () => ({ LOADED: 0, DELETED: 1 }), findByCodeLazy: () => record => record,
            findComponentByCodeLazy: code => code === "isReplyAuthorBlocked:" ? props => { records.push([props.referencedMessage.message]); return null; }
                : code === "buttonClassName:" ? ({ label }) => ui.element("button", { "aria-label": label }) : props => { records.push([props.message]); return null; },
            IconUtils: { getDefaultAvatarURL: () => "avatar" }, getIntlMessage: name => name, discordText: (_hash, english) => english, mentionContent: () => "pill"
        });
        const ids = { message: (_channel, id) => id, member: id => id };
        const props = { ids, names, channel: { id: "1" }, message: shown, groupId: shown.id, find() {}, attachmentsId: "ic-poll-msg-1" };
        ui.render(preview ? NativeMessage : DiscordMessage, preview ? { ...props, preview } : {
            ...props, parent: { ...shown, id: "msg-0" }, message: { ...shown, replyTo: "msg-0" }, actions: { self: "m_a", edit() {}, async remove() {} }
        });
        return { records, edit: !!ui.find("EDIT_MESSAGE") };
    };
    const { records, edit } = draw(asked);
    const [own, about] = records.find(([, intercord]) => intercord), [quote] = records.find(([, intercord]) => !intercord);
    assert.deepEqual([own.content, own.customRenderedContent, edit], ["", undefined, false]);
    assert.match(about.describedBy, /ic-poll-msg-1/);
    assert.equal(quote.content.replaceAll("\u200b", ""), question);
    assert.equal(draw(asked, true).records[0][0].customRenderedContent.content.join(), question);
    const text = draw(plain);
    assert.equal(text.edit, true);
    assert.equal(text.records.find(([, intercord]) => intercord)[0].customRenderedContent.content, "pill");
});
