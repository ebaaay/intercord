import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { changeDraft, deliverDraft, updateChannelDraft } from "../plugin/draft.ts";
import { handleSearchKey } from "../plugin/messageKeys.ts";

// Render the conversation and transcript with one already loaded page. Stop at
// the controls supplied to Discord: no host, network, timers or effects.
function fixture(messages) {
    const state = [messages];
    let cursor, input, menu, rows, row;
    const stub = () => {};
    const host = {
        findByCodeLazy: () => stub, findCssClassesLazy: () => ({}), findByPropsLazy: stub,
        findExportedComponentLazy: stub, findComponentByCodeLazy: stub, classes: stub,
        useMemo: make => make(), useRef: current => ({ current }), useStateFromStores: stub,
        useLayoutEffect: stub, useEffect: stub, LocaleStore: { locale: "en" },
        useState(initial) {
            const index = cursor++;
            return [state[index] ?? initial, value => { state[index] = value; }];
        },
        getUserSettingLazy: stub, IconUtils: { getDefaultAvatarURL: stub }, canPost: () => true, changeDraft,
        Menu: { MenuItem: "item" }, ContextMenuApi: { openContextMenu(event, render) { menu = render(); } },
        useChannelRecord: stub, createHistorySync: stub, guardHistoryWrite: stub, hasReplyTarget: stub, handleSearchKey
    };
    const React = {
        createElement(type, props, ...children) {
            if (type === "input") input = props;
            if (props?.onContextMenuCapture) row = props;
            if (props?.message) rows.push(props);
            return { ...props, type, children };
        }
    };
    function load(file, extra = "") {
        const source = readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
        const { outputText } = ts.transpileModule(source + extra, {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
        });
        const exports = {};
        runInNewContext(outputText, { exports, React, require: () => host });
        return exports;
    }
    Object.assign(host, load("MessageMenu.tsx"));
    host.bindMessageMenu("menu", handlers => handlers);
    const { DiscordMessage } = load("DiscordMessage.tsx");
    const { openMemberMenu } = load("MemberRoles.tsx");
    const { Conversation } = load("Community.tsx", "\nexport { Conversation };");
    return (members, draft, update) => {
        cursor = 0;
        rows = [];
        const room = { server: { members, canSend: !!update }, channel: { id: "general", name: "general" } };
        const view = Conversation({ room, expanded: true, draft, update });
        const transcript = view.chat.children.find(child => child?.messages);
        transcript.type(transcript);
        function select(member) {
            openMemberMenu({ preventDefault: stub, stopPropagation: stub }, member, view.members.find);
            const item = menu.children.find(child => child.id === "filter");
            assert.equal(item.label, "Messages by " + member.name);
            item.action();
        }
        function openReply(message) {
            DiscordMessage(rows.find(props => props.message === message));
            row.onContextMenuCapture({ target: { closest: () => null }, preventDefault: stub, stopPropagation: stub });
            return menu.reply;
        }
        return { select, rows: rows.map(props => props.message.id), input, openReply, clear: () => transcript.find("") };
    };
}

test("Messages by selects one member, not namesakes, partial names or mentions", () => {
    const members = ["Ren", "Ren", "Renato", "Mina", "Kit"].map((name, i) => ({ id: "user" + i, name }));
    const messages = members.map(({ id }, i) => ({
        id: "m" + i, authorId: id, content: i === 3 ? "Hi Ren" : "Hello", createdAt: "2026-01-01T00:00:00Z"
    }));
    const render = fixture(messages);
    const view = () => render(members);
    view().select(members[0]);
    assert.deepEqual(view().rows, ["m0"]);
    assert.equal(view().input.value, "Ren");
    view().select(members[1]);
    assert.deepEqual(view().rows, ["m1"]);
    members[1] = { ...members[1], name: "Sam" };
    assert.equal(view().input.value, "Sam");
    assert.deepEqual(view().rows, ["m1"]);

    // A roster refresh must not silently switch a missing member to free text.
    const missing = render(members.filter(m => m.id !== "user1"));
    assert.equal(missing.input.value, "Unknown member");
    assert.deepEqual(missing.rows, ["m1"]);
    missing.clear(); // A reply can clear search to reveal its parent.
    assert.deepEqual(view().rows, messages.map(m => m.id));

    // Typing switches back to ordinary case-insensitive text and name search.
    view().select(members[1]);
    view().input.onChange({ target: { value: " rEn " } });
    assert.deepEqual(view().rows, ["m0", "m2", "m3"]);
    view().select(members[1]);
    let prevented = false;
    view().input.onKeyDown({ key: "Escape", nativeEvent: {}, preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.equal(view().input.value, "");
    assert.deepEqual(view().rows, messages.map(m => m.id));
});

test("choosing Reply from an open menu uses the draft at selection time", async () => {
    const parent = { id: "parent", authorId: "ren", content: "Hello", createdAt: "2026-01-01T00:00:00Z" };
    const other = { ...parent, id: "other" };
    const render = fixture([parent, other]);
    let drafts = new Map([["general", { text: "First", plain: true }]]);
    const current = () => drafts.get("general");
    const update = change => { drafts = updateChannelDraft(drafts, "general", change); };
    const open = (target = parent) => render([], current(), update).openReply(target);
    const acknowledgement = Promise.withResolvers();
    const sent = deliverDraft(current(), update, () => acknowledgement.promise);
    const choose = open();
    acknowledgement.resolve();
    assert.equal(await sent, true);
    render([], current(), update); // The open menu still owns its original callback.
    choose();
    assert.deepEqual(current(), { text: "", plain: true, reply: parent });

    for (const target of [parent, other]) {
        update(changeDraft(current(), "Second", parent));
        const retry = Promise.withResolvers();
        const delivery = deliverDraft(current(), update, () => retry.promise);
        const pending = current();
        open(other)(); // Selecting while the write is still pending must do nothing.
        assert.equal(current(), pending);

        const select = open(target);
        retry.reject(new Error("Offline"));
        assert.equal(await delivery, false);
        const failed = current();
        assert.equal(failed.failedNonce, pending.sending.nonce);
        render([], current(), update);
        select();
        if (target === parent) assert.equal(current(), failed);
        else assert.deepEqual(current(), { text: "Second", plain: true, reply: other });
    }
});
