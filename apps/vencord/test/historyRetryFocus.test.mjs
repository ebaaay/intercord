import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("Community.tsx",
    readFileSync(new URL("../plugin/Community.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const conversation = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "Conversation");
assert.ok(conversation);
const { outputText } = ts.transpileModule(conversation.getText(source) + "\nmodule.exports = Conversation;", {
    fileName: "Conversation.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
});

function find(node, match) {
    if (!node) return;
    if (match(node)) return node;
    for (const child of node.children ?? []) {
        const result = find(child, match);
        if (result) return result;
    }
}

// Model the two sides of the renderer commit explicitly: detach the older ref
// while its button is focused, then clear focus when that element is removed.
// The companion jsdom check exercises the same sequence with real React.
function standardRoom(hasSemanticTitle = true) {
    const doc = { body: {}, activeElement: null };
    doc.activeElement = doc.body;
    const retry = {}, outside = {};
    let focusCount = 0, plainFocusCount = 0, refreshCount = 0;
    const title = {
        tabIndex: undefined,
        hasAttribute: () => title.tabIndex !== undefined,
        focus: () => { plainFocusCount++; doc.activeElement = title; }
    };
    const heading = {
        tabIndex: undefined,
        hasAttribute: () => heading.tabIndex !== undefined,
        focus: () => { focusCount++; doc.activeElement = heading; }
    };
    title.closest = () => hasSemanticTitle ? heading : null;
    const alert = { contains: node => node === retry };
    const history = { offline: true, refresh: () => { refreshCount++; } };
    const room = {
        address: "fixture.example/retro",
        server: { origin: "https://fixture.example", id: "retro", members: [], canSend: false },
        channel: { id: "general", discordId: "10", name: "general", type: "text" },
        ids: {},
        session: { visit: "one", memberId: "fixture-member" }
    };
    const noop = () => {};
    const hooks = [];
    let position = 0, layout = [], lastAlertRef;
    function changed(current, previous) {
        return previous === undefined || current.length !== previous.length || current.some((x, i) => !Object.is(x, previous[i]));
    }
    const module = { exports: undefined };
    const root = {
        document: doc,
        module,
        React: { createElement: (type, props, ...children) => ({ ...props, type, children }) },
        Header: { Icon: "toolbar-icon", ChannelIcon: "channel-icon", Title: "channel-title" },
        Button: "button",
        ChannelView: "channel-view",
        TextIcon: "text-icon",
        AnnouncementsIcon: "announcements-icon",
        MembersIcon: "members-icon",
        SearchIcon: "search-icon",
        chat: {}, search: {}, classes: noop,
        MemberList: "member-list", Transcript: "transcript", Composer: "composer",
        useChannelRecord: noop,
        useHistory: () => history,
        hasReplyTarget: () => false,
        useRef(initial) {
            const slot = position++;
            return hooks[slot] ??= { current: initial };
        },
        useMemo(get, deps) {
            const slot = position++;
            if (changed(deps, hooks[slot]?.deps)) hooks[slot] = { deps, value: get() };
            return hooks[slot].value;
        },
        useLayoutEffect(fn, deps) {
            const slot = position++;
            if (changed(deps, hooks[slot]?.deps)) layout.push(fn);
            hooks[slot] = { deps };
        },
        useState: first => [first, noop]
    };
    runInNewContext(outputText, root);
    function commit() {
        position = 0;
        layout = [];
        const rendered = module.exports({ room, draft: { text: "" }, update: noop, expanded: false, toggle: noop });
        const next = find(rendered.chat, child => child.role === "alert");
        const label = find(rendered.header, child => child.className === "ic-ellipsis");
        if (label?.ref) label.ref.current = title;
        if (lastAlertRef !== next?.ref) {
            lastAlertRef?.(null);
            next?.ref?.(alert);
        }
        lastAlertRef = next?.ref;
        if (!next && doc.activeElement === retry) doc.activeElement = doc.body;
        for (const effect of layout) effect();
        return find(next, child => child.type === "button" && child.children[0] === "Retry");
    }
    const retryButton = commit();
    assert.ok(retryButton);
    doc.activeElement = retry;
    retryButton.onClick();
    assert.equal(refreshCount, 1);
    function success() {
        history.messages = [];
        history.offline = false;
        assert.equal(commit(), undefined);
    }
    return {
        doc, outside, heading, title, success,
        get focusCount() { return focusCount; },
        get plainFocusCount() { return plainFocusCount; }
    };
}

test("successful channel history Retry restores focus to the existing heading without a tab stop", () => {
    const room = standardRoom();
    room.success();
    assert.equal(room.focusCount, 1);
    assert.ok(room.doc.activeElement === room.heading);
    assert.equal(room.heading.tabIndex, -1);
});

test("successful channel history Retry does not steal focus the user has moved", () => {
    const room = standardRoom();
    room.doc.activeElement = room.outside;
    room.success();
    assert.equal(room.focusCount, 0);
    assert.ok(room.doc.activeElement === room.outside);
});

test("successful channel history Retry leaves plain title text alone without a semantic heading", () => {
    const room = standardRoom(false);
    room.success();
    assert.equal(room.focusCount, 0);
    assert.ok(room.doc.activeElement === room.doc.body);
    assert.equal(room.heading.tabIndex, undefined);
    assert.equal(room.plainFocusCount, 0);
    assert.equal(room.title.tabIndex, undefined);
});
