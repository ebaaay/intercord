// The stage on screen: who is where, who gets which button, and what a click sends.
import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const ada = "m_ada", bob = "m_bob", cat = "m_cat", dan = "m_dan";
const person = (id, name) => ({ id, name, role: "Members", color: "#fff", roles: [], discordId: { [bob]: "7" }[id] });
const members = [person(ada, "Ada"), person(bob, "Bob"), person(cat, "Cat"), person(dan, "Dan")];
const entry = (member, slot = null, state = {}) => [member, { member, muted: false, deafened: false, slot, ...state }];
const rights = { canAsk: true, canModerate: false };
const place = { visit: "v", accountId: "1", address: "host.test", channelId: "hall", channelName: "Hall", communityName: "Retro", memberId: ada, stage: rights };
const inStage = ({ stage, place: where, ...changes } = {}) => ({
    phase: "connected", seat: "listen", muted: false, deafened: false, microphone: false, speaking: new Set(),
    participants: new Map([entry(ada), entry(bob, 0), entry(cat), entry(dan)]), stage: { hands: [], invited: [], ...stage }, ...changes, place: { ...place, ...where }
});
const moderator = { place: { stage: { canAsk: true, canModerate: true } } };

function setup(t, call, { result = { state: "done" }, channel = {}, server = {} } = {}) {
    const ui = createRuntime(), steps = [], joined = [];
    let now = call, listens = 0;
    const voice = {
        subscribe: () => () => {}, snapshot: () => now, leave() {}, listen() { listens += 1; },
        stageStep(step) { steps.push({ ...step }); return Promise.resolve(typeof result === "function" ? result(step) : result); }
    };
    const host = {
        voice, canCall: true, useCallIn: () => now, MemberAvatar: "avatar", findExportedComponentLazy: name => name, Tooltip: ({ children }) => children[0]?.({}) ?? children({}),
        ChannelView: ({ header, chat }) => [header, chat], Header: Object.assign(({ children }) => children, { Icon: () => null, ChannelIcon: ({ icon }) => icon, Title: ({ children }) => children }),
        useChannelRecord: () => ({}), PictureControls: () => "PICTURES", chat: {}, MemberList: () => null
    };
    const { StageConversation } = ui.load("StageConversation.tsx", "", host);
    const room = { channel: { id: "hall", name: "Hall", type: "stage", topic: "High scores", canConnect: true, ...channel }, server: { members, stageChannels: { version: 1 }, ...server }, session: {}, address: "host.test", ids: {} };
    const show = next => { if (next) now = next; ui.render(StageConversation, { room, accountId: "1", join: () => joined.push(true), toggle() {} }); };
    show();
    return {
        ui, steps, joined, show, listens: () => listens,
        group: title => ui.all(({ type, props }) => type === "section" && props["aria-label"] === title)[0],
        names: title => ui.all(({ type, props }) => type === "section" && props["aria-label"] === title).flatMap(node => ui.all(({ type }) => type === "li", node)).map(node => ui.text(node)),
        buttons: () => ui.all(({ type }) => type === "button").map(node => node.props["aria-label"] ?? ui.text(node)).filter(Boolean),
        async press(name) {
            const found = ui.all(({ type }) => type === "button").find(node => (node.props["aria-label"] ?? ui.text(node)) === name);
            assert.ok(found, name + " is missing");
            found.props.onClick();
            await ui.settle();
            show();
        }
    };
}

test("before joining, the stage says who can hear it and that nobody hears the audience", t => {
    const { ui, buttons, joined } = setup(t);
    assert.match(ui.text(), /High scores.*The host of this community can hear the call\. You join in the audience, and nobody hears you there\./);
    assert.deepEqual(buttons(), ["Join Stage"]);
    ui.all(({ type }) => type === "button")[0].props.onClick();
    assert.equal(joined.length, 1);
    for (const [changes, text] of [[{ channel: { canConnect: false } }, /don’t have permission to join this stage/], [{ server: { stageChannels: undefined } }, /doesn’t offer stages/]]) {
        const refused = setup(t, undefined, changes);
        assert.match(refused.ui.text(), text);
        assert.deepEqual(refused.buttons(), []);
    }
});

test("speakers stand above, and hands come first in the audience, in their order", t => {
    const { names } = setup(t, inStage({ stage: { hands: [dan, cat] }, speaking: new Set([bob]) }));
    assert.deepEqual(names("Speakers").map(text => text.replaceAll("null", "")), ["Bob, speaking"]);
    assert.deepEqual(names("Audience").map(text => text.replaceAll(/null|false/g, "")), ["Dan, wants to speak", "Cat, wants to speak", "Ada"]);
    const own = setup(t, inStage({ seat: "publish" }));
    assert.deepEqual(own.names("Speakers").map(text => text.replaceAll(/null|false/g, "")), ["Ada", "Bob"]);
});

test("without the right to decide, nobody sees a button about somebody else", async t => {
    const view = setup(t, inStage({ stage: { hands: [cat], invited: [dan] } }));
    assert.deepEqual(view.buttons(), ["Request to Speak", "Deafen", "Leave Quietly"]);
    assert.ok(!view.ui.text().includes("PICTURES"), "no camera on a stage");
    await view.press("Request to Speak");
    assert.deepEqual(view.steps, [{ do: "raise" }]);
    view.show(inStage({ stage: { hands: [ada] } }));
    assert.deepEqual(view.buttons(), ["Cancel Request", "Deafen", "Leave Quietly"]);
    await view.press("Cancel Request");
    assert.deepEqual(view.steps.at(-1), { do: "lower" });
    // Somebody who may not ask has no button for it.
    view.show(inStage({ place: { stage: { canAsk: false, canModerate: false } } }));
    assert.deepEqual(view.buttons(), ["Deafen", "Leave Quietly"]);
});

test("an invitation has Accept and Decline, and nothing happens before a click", async t => {
    const view = setup(t, inStage({ stage: { invited: [ada] } }));
    assert.match(view.ui.text(), /You’re invited to speak\. If you accept, your microphone is used/);
    assert.deepEqual(view.buttons(), ["Accept", "Decline", "Deafen", "Leave Quietly"]);
    assert.deepEqual(view.steps, []);
    await view.press("Decline");
    await view.press("Accept");
    assert.deepEqual(view.steps, [{ do: "decline" }, { do: "speak" }]);
    // It is gone when the host says so, and a speaker has none.
    view.show(inStage());
    assert.ok(!view.buttons().includes("Accept"));
    view.show(inStage({ seat: "publish", stage: { invited: [ada] } }));
    assert.ok(!view.buttons().includes("Accept"));
});

test("a speaker can mute and go back, which closes the microphone without asking the host", async t => {
    const view = setup(t, inStage({ seat: "publish", microphone: true }));
    assert.deepEqual(view.buttons(), ["Move to Audience", "Mute", "Deafen", "Leave Quietly"]);
    await view.press("Move to Audience");
    assert.deepEqual([view.listens(), view.steps], [1, []]);
});

test("a moderator invites, withdraws, dismisses and sends back, each about the right person", async t => {
    const view = setup(t, inStage({ ...moderator, stage: { hands: [dan], invited: [cat] } }));
    assert.deepEqual(view.buttons(), ["Move to Audience: Bob", "Invite to Speak: Dan", "Dismiss: Dan", "Withdraw Invitation: Cat", "Speak on Stage", "Deafen", "Leave Quietly"]);
    for (const [name, step] of [["Move to Audience: Bob", { do: "back", member: bob, discordId: "7" }], ["Invite to Speak: Dan", { do: "invite", member: dan }],
        ["Dismiss: Dan", { do: "back", member: dan }], ["Withdraw Invitation: Cat", { do: "back", member: cat }], ["Speak on Stage", { do: "speak" }]]) {
        await view.press(name);
        assert.deepEqual(view.steps.at(-1), step);
    }
    // Without a connection nothing can be decided.
    view.show(inStage({ ...moderator, phase: "reconnecting" }));
    assert.deepEqual(view.buttons(), ["Deafen", "Leave Quietly"]);
});

test("a step that fails says so, and one whose end is not confirmed does not claim silence", async t => {
    for (const [state, name, text] of [["closing", "Move to Audience: Bob", /still closing their microphone\. They may be heard for up to a minute/],
        ["denied", "Move to Audience: Bob", /can’t decide who speaks here any more/], ["gone", "Move to Audience: Bob", /not in this stage any more/],
        ["full", "Speak on Stage", /no free place for another speaker/], ["unclear", "Speak on Stage", /Try again/]]) {
        const view = setup(t, inStage(moderator), { result: { state } });
        await view.press(name);
        assert.match(view.ui.text(), text, state);
    }
});

test("two clicks at once send one step", async t => {
    const answer = Promise.withResolvers();
    const view = setup(t, inStage(moderator), { result: () => answer.promise });
    const button = view.ui.all(({ type, props }) => type === "button" && props["aria-label"] === "Move to Audience: Bob")[0];
    button.props.onClick();
    button.props.onClick();
    answer.resolve({ state: "done" });
    await view.ui.settle();
    assert.equal(view.steps.length, 1);
});

test("the channel list shows the speakers and counts the others", () => {
    const ui = createRuntime();
    const { VoicePeople, peopleHeight } = ui.load("VoicePeople.tsx", "", { findExportedComponentLazy: name => name, MemberAvatar: "avatar" });
    const rows = call => { ui.render(VoicePeople, { call, members, name: "Hall" }); return ui.all(({ type }) => type === "li").map(node => ui.text(node).replaceAll(/null|false/g, "")); };
    assert.deepEqual(rows(inStage()), ["Bob", "3 listening"]);
    assert.equal(peopleHeight(inStage()), 2 * 32 + 4);
    const all = inStage({ participants: new Map([entry(bob, 0)]) });
    assert.deepEqual([rows(all), peopleHeight(all)], [["Bob"], 32 + 4]);
});
