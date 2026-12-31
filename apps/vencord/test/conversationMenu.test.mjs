import assert from "node:assert/strict";
import test from "node:test";

import { changeDraft, changeDraftAttachments, deliverDraft, hasReplyTarget, updateChannelDraft } from "../plugin/draft.ts";
import { draftAttachment } from "../plugin/imageMetadata.ts";
import { handleSearchKey } from "../plugin/messageKeys.ts";
import { matchesSearch } from "../plugin/transcriptSearch.ts";
import { createLoader } from "./pluginLoader.mjs";

// Render the conversation and transcript with one already loaded page. Stop at
// the controls supplied to Discord: no host, network, timers or effects.
function fixture(messages, requestAnimationFrame = assert.fail, attachmentLimits, i18n, hostSearch) {
    const state = [messages];
    let cursor, input, menu, opened, rows, row;
    const stub = () => {};
    const host = {
        ...hostSearch && { useMemberSearch: () => hostSearch },
        findByCodeLazy: () => stub, findCssClassesLazy: () => ({}), findByPropsLazy: stub,
        findExportedComponentLazy: stub, findComponentByCodeLazy: stub, classes: stub,
        useMemo: make => make(), useRef: current => ({ current }), useStateFromStores: stub,
        useRowNavigator: () => ({ containerProps: { ref: {} } }), RowNavigatorProvider: "navigator",
        useLayoutEffect: stub, useEffect: stub, LocaleStore: { locale: "en" },
        useState(initial) {
            const index = cursor++;
            return [state[index] ?? initial, value => { state[index] = value; }];
        },
        getUserSettingLazy: stub, IconUtils: { getDefaultAvatarURL: stub }, canPost: () => true, canAttach: () => true, changeDraft,
        changeDraftAttachments, draftAttachment, attachmentApi: {},
        Menu: { MenuItem: "item" }, ContextMenuApi: { openContextMenu(event, render) {
            opened = render();
            const content = opened.type(opened);
            menu = content.type === "section" ? content.children[0] : content;
        } },
        useChannelRecord: stub, createHistorySync: stub, guardHistoryWrite: stub, hasReplyTarget, handleSearchKey, matchesSearch,
        // The menu asks who may act on the author. Without a session, nobody.
        React: { createElement: (type, props, ...children) => ({ type, ...props, children }) },
        ReplyBar: "bar", i18n: i18n ?? { intl: { formatToPlainString: stub }, t: {} }, getIntlMessageFromHash: stub
    };
    const React = {
        createElement(type, props, ...children) {
            if (type === "input") input = props;
            if (props?.onContextMenuCapture) row = props;
            if (props?.message) rows.push(props);
            return { ...props, type, children };
        }
    };
    const load = createLoader({ host, globals: { React, crypto, requestAnimationFrame } });
    Object.assign(host, load("MessageMenu.tsx"));
    host.bindMessageMenu("menu", handlers => handlers);
    const { DiscordMessage } = load("DiscordMessage.tsx");
    const { openMemberMenu } = load("MemberRoles.tsx");
    const { Conversation } = load("Conversation.tsx", "Conversation");
    const render = (members, draft = { text: "" }, update) => {
        cursor = 0;
        rows = [];
        const room = { server: { members, canSend: !!update }, channel: { id: "general", name: "general", canSend: true } };
        if (attachmentLimits) {
            room.session = { memberId: "user0" };
            Object.assign(room.server, { messageAttachments: { version: 1 }, attachmentLimits });
        }
        const view = Conversation({ room, expanded: true, draft, update });
        const transcript = view.chat.children.find(child => child?.messages);
        transcript.type(transcript);
        function select(member) {
            openMemberMenu({ preventDefault: stub, stopPropagation: stub }, member, view.members.find, {});
            const item = menu.children.find(child => child.id === "filter");
            assert.equal(item.label, "Messages by " + member.name);
            item.action();
        }
        function openReply(message) {
            DiscordMessage(rows.find(props => props.message === message));
            row.onContextMenuCapture({ target: { closest: () => null }, preventDefault: stub, stopPropagation: stub });
            return menu.reply;
        }
        // Whom a menu on this message, or on the quote above it, is about.
        function menuAuthor(message, quote = false) {
            DiscordMessage(rows.find(props => props.message === message));
            const target = { closest: selector => quote && selector === ".ic-quote" ? {} : null };
            row.onContextMenuCapture({ target, preventDefault: stub, stopPropagation: stub });
            return opened.author?.id;
        }
        function composer() {
            const element = view.chat.children.find(child => child?.draft);
            // The composer needs them to end the typing mark of an author.
            assert.equal(element.messages, messages);
            return element.type(element);
        }
        return { select, composer, rows: rows.map(props => props.message.id), input, openReply, menuAuthor, clear: () => transcript.find("") };
    };
    return render;
}

test("the search box takes Discord's words as both its visible text and its name", () => {
    // Discord's Spanish message "Search {name}". Any other hash has none.
    const message = Symbol("search");
    const spanish = { t: { LDZtFO: message }, intl: { formatToPlainString: (key, { name }) => key === message ? "Buscar " + name : "" } };
    const searchBox = i18n => fixture([], assert.fail, undefined, i18n)([]).input;
    const translated = searchBox(spanish);
    assert.deepEqual([translated.placeholder, translated["aria-label"]], ["Buscar #general", "Buscar #general"]);
    const unknown = searchBox({ ...spanish, t: {} });
    assert.deepEqual([unknown.placeholder, unknown["aria-label"]], ["Search #general", "Search #general"]);
});

test("Enter submits the host search and leaves an IME Enter alone", () => {
    const submit = test.mock.fn();
    const { input } = fixture([], assert.fail, undefined, undefined, { enabled: true, input: "words", submit })([]);
    const key = { key: "Enter", nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} };
    input.onKeyDown({ ...key, nativeEvent: { isComposing: true } });
    assert.equal(submit.mock.callCount(), 0);
    input.onKeyDown(key);
    assert.equal(submit.mock.callCount(), 1);
});

test("the desktop file picker honors the host's byte and count limits", async () => {
    const render = fixture([], assert.fail, { maxFileBytes: 3, maxFilesPerMessage: 1 });
    let draft = { text: "" };
    const composer = () => render([], draft, change => { draft = change(draft); }).composer();
    const controls = () => composer().children.find(child => child?.className === "ic-attachment-controls");
    // The plus inside the message box, which Discord's editor asks for.
    function plus(node = composer()) {
        return node?.attach?.() ?? node?.children?.flat().map(child => plus(child ?? {})).find(Boolean);
    }
    const picker = () => controls().children.find(child => child?.type === "input");
    function select(files, input = picker()) {
        const currentTarget = { files, value: "selection" };
        const added = input.onChange({ currentTarget });
        assert.equal(currentTarget.value, "");
        return added;
    }
    assert.deepEqual([plus()["aria-label"], plus()["aria-disabled"]], ["Attach files", false]);
    const within = new File(["bye"], "bye.txt");
    await select([new File(["hello"], "hello.txt")]);
    assert.equal(draft.attachments, undefined);
    assert.match(controls().children.find(child => child?.role === "alert").children.join(""), /1 nonempty file, each no larger than 3 bytes/);
    await select([within, within]);
    assert.equal(draft.attachments, undefined);
    // A second choice while the first one is prepared would pass the limit.
    const input = picker();
    await Promise.all([select([within], input), select([within], input)]);
    assert.equal(draft.attachments.length, 1);
    assert.equal(draft.attachments[0].file, within);
    assert.equal(plus()["aria-disabled"], true);
});

test("a chosen photo loses its metadata, and the sender hears about a file that keeps it", async () => {
    const render = fixture([], assert.fail, { maxFileBytes: 100, maxFilesPerMessage: 4 });
    let draft = { text: "" };
    const controls = () => render([], draft, change => { draft = change(draft); })
        .composer().children.find(child => child?.className === "ic-attachment-controls");
    const warnings = () => controls().children.flat().filter(child => child?.role === "alert");
    const select = files => controls().children.find(child => child?.type === "input")
        .onChange({ currentTarget: { files, value: "selection" } });
    const picture = Buffer.from("ffd8ffdb00040102ffd9", "hex");
    const photo = Buffer.concat([picture.subarray(0, 2), Buffer.from("fffe0008534543524554", "hex"), picture.subarray(2)]);
    await select([new File([photo], "photo.jpg", { type: "image/jpeg" })]);
    assert.deepEqual(Buffer.from(await draft.attachments[0].file.arrayBuffer()), picture);
    assert.deepEqual(warnings(), []);
    // The same picker works again afterwards, and so does sending.
    const picker = controls().children.find(child => child?.type === "input");
    const video = new File(["video"], "clip.mp4", { type: "video/mp4" }), text = new File(["text"], "a.txt", { type: "text/plain" });
    for (const file of [video, text]) await picker.onChange({ currentTarget: { files: [file], value: "selection" } });
    assert.equal(draft.attachments.length, 3);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0].children.flat().map(child => child?.children?.join("") ?? child).join(""), /clip\.mp4 may contain the place/);
});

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
    assert.equal(missing.input.value, "Member er1");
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

test("transcript search finds dotted and dotless i in text and author names", () => {
    const members = [{ id: "a", name: "Ada" }, { id: "b", name: "\u0130zmir" }];
    const messages = [["m0", "a", "\u0130zmir"], ["m1", "b", "merhaba"], ["m2", "a", "izmir"], ["m3", "a", "ankara"]]
        .map(([id, authorId, content]) => ({ id, authorId, content, createdAt: "2026-01-01T00:00:00Z" }));
    const render = fixture(messages);
    const view = () => render(members);
    for (const value of ["izmir", " \u0130ZM\u0130R "]) {
        view().input.onChange({ target: { value } });
        assert.deepEqual(view().rows, ["m0", "m1", "m2"], value);
    }
});

test("the menu of a message is about its author, and that of a quote about the quoted one", () => {
    const parent = { id: "parent", authorId: "ren", content: "Hello", createdAt: "2026-01-01T00:00:00Z" };
    const answer = { ...parent, id: "answer", authorId: "kai", replyTo: "parent" };
    const members = ["ren", "kai"].map(id => ({ id, name: id }));
    const view = fixture([parent, answer])(members);
    assert.deepEqual([view.menuAuthor(parent), view.menuAuthor(answer), view.menuAuthor(answer, true)], ["ren", "kai", "ren"]);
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

test("keyboard activation of the reply bar follows the jump without stealing later focus", () => {
    const reply = { id: "parent", authorId: "ren", content: "Hello", createdAt: "2026-01-01T00:00:00Z" };
    for (const fallback of [false, true]) {
        let frame;
        const render = fixture([reply], callback => { frame = callback; });
        const view = () => render([], { text: "draft", reply }, assert.fail);
        for (const mode of ["visible", "filtered", "moved", "unmounted", "pointer"]) {
            const deferred = mode !== "visible" && mode !== "pointer";
            view().input.onChange({ target: { value: deferred ? "unrelated" : "" } });
            const footer = view().composer();
            const bar = footer.children.find(child => child?.fallback);
            const jump = fallback ? bar.fallback().children[0].children[0].children[0].onClick : bar.children[0].jump;
            const calls = [];
            const trigger = {};
            const ownerDocument = { activeElement: trigger };
            const row = {
                ownerDocument,
                scrollIntoView: options => calls.push(options.block),
                querySelector: selector => selector === '[role="article"]'
                    ? { focus: options => calls.push(options.preventScroll) } : null
            };
            let visible = view().rows.includes(reply.id);
            footer.ref.current = { closest: scope => scope === ".ic-community" ? {
                querySelector: selector => visible && selector === "#ic-post-parent" ? row : null
            } : null };
            const event = { detail: mode === "pointer" ? 1 : 0, currentTarget: trigger };
            jump(event);
            event.currentTarget = null;
            if (deferred) {
                assert.deepEqual(calls, []);
                visible = view().rows.includes(reply.id);
                assert.ok(visible);
                if (mode === "moved") ownerDocument.activeElement = {};
                if (mode === "unmounted") footer.ref.current = null;
                frame();
                frame = undefined;
            }
            const expected = mode === "unmounted" ? [] : mode === "pointer" || mode === "moved" ? ["center"] : ["center", true];
            assert.deepEqual(calls, expected, mode);
        }
    }
});
