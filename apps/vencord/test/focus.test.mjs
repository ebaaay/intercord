import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";

const h = (type, props = {}, ...children) => ({ type, key: props.key, props: { ...props, children } });
const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43);
const at = "2026-01-02T03:04:05.000Z";
const post = (id, authorId = bob) => ({ id, authorId, content: "Text " + id, createdAt: at });
// The test runner would copy whole trees of a failed comparison between nodes.
const same = (node, expected) => assert.ok(node === expected, `${node?.describe()} is not ${expected?.describe()}`);
const people = [{ id: alice, name: "Alice", role: "Staff" }, { id: bob, name: "Bob", role: "Staff" }];

test("a failed comparison with a node prints a line, not the whole document", () => {
    const dom = createDom();
    const button = key => ({ type: "button", key, props: {}, children: [] });
    dom.commit({ type: "div", props: {}, children: [button("one"), button("two")] });
    const [one, two] = dom.body.querySelectorAll("button");
    assert.ok(one && two);
    assert.throws(() => assert.equal(one, null), ({ message }) => message.length < 500);
    assert.notDeepEqual(one, two);
});

// Real components, a real order of effects and real focus. Discord's own parts are plain elements.
function mount(file, names, overrides = {}) {
    const dom = createDom();
    const timers = [], keys = [], navigators = {}, scroll = { distance: 0 };
    const window = {
        innerWidth: 500, document: dom.document,
        addEventListener: (type, run, capture) => keys.push({ type, run, capture }),
        removeEventListener: (type, run) => { keys.splice(keys.findIndex(item => item.run === run), 1); }
    };
    const ui = createRuntime({
        commit: dom.commit,
        globals: { document: dom.document, window, requestAnimationFrame: dom.requestAnimationFrame, cancelAnimationFrame() {}, setTimeout: run => timers.push(run) }
    });
    let cache;
    const parts = ui.load(file, names, {
        findComponentByCodeLazy: code => code === "editorClassName" ? "textarea" : () => null,
        ScrollerAuto({ ref, onScroll, children }) {
            scroll.run = onScroll;
            if (ref) ref.current = { scrollToBottom() {}, getDistanceFromBottom: () => scroll.distance };
            return children;
        },
        LocaleStore: { locale: "en" }, AccessibilityStore: {}, useStateFromStores: () => 16, observeReadTail() {},
        Header: Object.assign(({ toolbar, children }) => [toolbar, children], { Icon: () => null, ChannelIcon: () => null, Title: ({ wrapperClassName, children }) => h("div", { className: wrapperClassName }, h("h1", {}, children)) }),
        useRowNavigator(options) {
            const navigator = navigators[options.id] ??= { id: options.id, entries: [], containerProps: { tabIndex: 0, ref: { current: null } } };
            return Object.assign(navigator, { options, setFocus: id => navigator.entries.push(id) });
        },
        DiscordMessage: props => {
            (cache ??= {})[props.message.id] = props;
            return h("div", { role: "article", tabIndex: -1, "aria-label": props.message.id });
        },
        ...overrides
    });
    const labelled = name => dom.document.querySelector(`[aria-label="${name}"]`);
    const label = () => dom.focused.getAttribute("aria-label") ?? dom.focused.type;
    return { ...parts, ui, dom, timers, keys, navigators, scroll, labelled, label, row: id => cache[id] };
}

const channel = (id, type = "text") => ({
    id, name: id, category: "Text", topic: "", type, canSend: true, canPost: true, ...type === "forum" && { forum: { tags: [] } }
});

async function community(...channels) {
    const notices = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const session = { visit: "visit", memberId: alice, id: "retro", origin: "https://host.test", domain: "host.test", disconnect: assert.fail, check() {}, renamed() {} };
    const view = mount("Community.tsx", "Session", {
        GuildSidebar: ({ list }) => list,
        GuildChannels: ({ channels, select }) => channels.map(item =>
            h("button", { key: item.id, id: "ic-channel-" + item.id, "aria-label": "open " + item.id, onClick: () => select(item) })),
        api: {
            community: async () => ({
                id: session.id, origin: session.origin, domain: session.domain, name: "Retro", canSend: true, memberId: alice, members: people, channels
            }),
            history: async () => [post("1")]
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} }
    });
    view.ui.render(view.Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    await view.ui.settle();
    return {
        ...view,
        async choose(id) {
            view.labelled("open " + id).focus();
            view.labelled("open " + id).props.onClick();
            await view.ui.settle();
        },
        async lose(id) {
            channels = channels.filter(item => item.id !== id);
            notices.pop()("refresh"); // Older ones belong to a watch that has ended.;
            await view.ui.settle();
        },
        async refresh() {
            channels = channels.map(item => ({ ...item, topic: item.topic + "!" }));
            notices.pop()("refresh");
            await view.ui.settle();
        }
    };
}
const editor = view => view.dom.focused.getAttribute("placeholder");

test("choosing a channel continues in its message box, or on the heading of a forum", async () => {
    const view = await community(channel("general"), channel("news"), channel("help", "forum"));
    same(view.dom.focused, view.dom.body);
    await view.choose("news");
    assert.equal(editor(view), "Message #news");
    await view.choose("help");
    assert.equal(view.label(), "h1");
});

test("losing the open channel continues in the next one, but only for someone who was in it", async () => {
    const view = await community(channel("general"), channel("news"), channel("off"));
    await view.choose("news");
    await view.lose("news");
    assert.equal(editor(view), "Message #general");
    view.labelled("open off").focus();
    await view.lose("general");
    same(view.labelled("open general"), null);
    assert.equal(view.label(), "open off");
    await view.choose("off");
    await view.lose("off");
    assert.equal(view.dom.focused.className, "ic-loading");
});

function channelList(bind) {
    const view = mount("GuildChannels.tsx", "GuildChannels");
    view.bindList(function () { this.setListRef(bind(this)); return h("list"); });
    const show = (selected, channels = ["general", "news", "off"]) => view.ui.render(view.GuildChannels, {
        ids: { category: key => key }, read: { muted: new Set(), unread: new Set(), pinned: new Set() }, selected, select() {}, channels: channels.map(id => channel(id))
    });
    return { show, frame: view.dom.frame };
}

test("the open channel is shown once a new channel list is measured, and only when it changes", () => {
    let measured = false;
    const shown = [];
    const scroller = { getScrollerNode: () => null, scrollToIndex: ({ section, row }) => { if (measured) shown.push([section, row]); } };
    const { show, frame } = channelList(() => scroller);
    show("news");
    assert.deepEqual(shown, []);
    measured = true;
    frame();
    assert.deepEqual(shown, [[0, 1]]);
    show("news", ["general", "news"]);
    frame();
    assert.equal(shown.length, 1, "another directory moves nothing");
    show("general", ["general", "news"]);
    assert.deepEqual(shown.at(-1), [0, 0]);
});

test("the channel-list retry finds the selected ID after a channel is inserted above it", () => {
    let measured = false;
    const shown = [];
    const { show, frame } = channelList(list => ({
        scrollToIndex({ section, row }) {
            if (measured) shown.push(list.getAnchorId(section, row));
        }
    }));
    show("news");
    show("news", ["new", "general", "news", "off"]);
    measured = true;
    frame();
    assert.deepEqual(shown, ["news"]);
});

test("the channel-list retry preserves user scrolling whether the first attempt worked or not", async t => {
    for (const measured of [true, false]) {
        await t.test(measured ? "measured on entry" : "not measured on entry", () => {
            let ready = measured;
            const node = new EventTarget();
            node.scrollTop = 0;
            let calls = 0;
            const { show, frame } = channelList(() => ({
                getScrollerNode: () => node,
                scrollToIndex() {
                    calls++;
                    if (ready) node.scrollTop = 34;
                }
            }));
            show("news");
            assert.equal(node.scrollTop, measured ? 34 : 0);
            node.scrollTop = 12;
            node.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: 12 }));
            ready = true;
            frame();
            assert.equal(node.scrollTop, 12);
            assert.equal(calls, 1);
        });
    }
});

test("the channel-list retry still reveals the selection when the browser clamps scroll after the list shrinks", () => {
    const node = new EventTarget();
    node.scrollTop = 80;
    let measured = false;
    const shown = [];
    const { show, frame } = channelList(list => ({
        getScrollerNode: () => node,
        scrollToIndex({ section, row }) {
            if (measured) shown.push(list.getAnchorId(section, row));
        }
    }));
    show("news", ["general", "news", "extra", "off"]);
    show("news", ["general", "news"]);
    node.scrollTop = 20;
    node.dispatchEvent(new Event("scroll"));
    measured = true;
    frame();
    assert.deepEqual(shown, ["news"]);
});

test("the channel-list retry yields to scroll input before the offset changes", () => {
    const inputs = [
        Object.assign(new Event("wheel"), { deltaY: 12 }),
        new Event("touchmove"),
        Object.assign(new Event("pointerdown"), { button: 0, clientX: 105 }),
        Object.assign(new Event("keydown"), { key: "PageDown" })
    ];
    for (const input of inputs) {
        const node = Object.assign(new EventTarget(), {
            scrollTop: 0, scrollHeight: 300, clientHeight: 100, clientLeft: 0, clientWidth: 100,
            getBoundingClientRect: () => ({ left: 0 })
        });
        let calls = 0;
        const { show, frame } = channelList(() => ({ getScrollerNode: () => node, scrollToIndex: () => { calls++; } }));
        show("news");
        node.dispatchEvent(input);
        frame();
        assert.equal(calls, 1, input.type);
    }
});

test("the channel list scrolls to a newly opened channel, and not on other changes", async () => {
    const view = await community(channel("general"), channel("news"));
    const { scrolled } = view.dom.document;
    assert.deepEqual(scrolled, ["ic-channel-general"]);
    await view.refresh();
    assert.match(view.ui.text(), /!/);
    assert.deepEqual(scrolled, ["ic-channel-general"]);
    await view.choose("news");
    await view.refresh();
    assert.deepEqual(scrolled, ["ic-channel-general", "ic-channel-news"]);
    await view.lose("news");
    assert.deepEqual(scrolled, ["ic-channel-general", "ic-channel-news", "ic-channel-general"]);
});

test("a held key acts only where it was pressed", async () => {
    const view = await community(channel("general"), channel("news"));
    const press = (key, repeat = false, code = undefined) => {
        const event = { key, repeat, code, target: view.dom.focused, preventDefault() { event.prevented = true; }, stopPropagation() { event.stopped = true; } };
        for (const { type, run, capture } of view.keys) if (type === "keydown" && capture) run(event);
        return !!event.prevented && !!event.stopped;
    };
    assert.equal(press("Enter", true), false);
    for (const key of ["Enter", " ", "e", "R"]) {
        view.labelled("open news").focus();
        assert.equal(press(key), false);
        assert.equal(press(key, true), false); // Still on the channel.
        await view.choose("news");
        assert.equal(editor(view), "Message #news");
        assert.equal(press(key, true), true);
        assert.equal(press(key, true), true);
        assert.equal(press("a", true), false);
        assert.equal(press(key), false); // A new press belongs to the message box.
        assert.equal(press(key, true), false);
        await view.choose("general");
    }
    // In an input method, the first press arrives as "Process".
    view.labelled("open news").focus();
    press("Enter");
    await view.choose("news");
    press("Process", false, "Enter");
    assert.equal(press("Enter", true), true);
    press("Process", false, "Space");
    assert.equal(press(" ", true), false);
    view.ui.render(() => null, {});
    assert.equal(view.keys.length, 0);
});

function conversation(messages, { session = { memberId: alice, visit: "visit" }, ...overrides } = {}) {
    let history = { messages, older: "idle", loadOlder() {} };
    const view = mount("Conversation.tsx", "Conversation", { useHistory: () => history, ...overrides });
    const show = change => {
        history = { ...history, ...change };
        view.ui.render(props => h("div", { className: "ic-community" }, h(view.Conversation, props)), {
            markRead() {}, expanded: false, toggle() {}, draft: { text: "" }, update() {},
            room: { ids: { message: (_channel, id) => id }, address: "host.test", channel: channel("general"), session, server: { origin: "o", id: "s", canSend: true, members: people } }
        });
    };
    show();
    return { ...view, show, said: () => view.ui.text(view.ui.all(({ props }) => props.className === "ic-announcements")[0]) };
}

test("a conversation announces other people's messages, and none of its member's own", () => {
    const view = conversation([post("1")]);
    const [region] = view.ui.all(({ props }) => props.className === "ic-announcements");
    assert.equal(region.props["aria-live"], "polite");
    view.show({ messages: [post("1"), post("2", alice)] });
    assert.equal(view.said(), "");
    view.show({ messages: [post("1"), post("2", alice), post("3")] });
    assert.equal(view.said(), "Bob: Text 3");
    view.show({ messages: undefined });
    assert.equal(view.said(), "");
});

test("a closed conversation announces nothing more", () => {
    const events = [];
    const view = conversation([post("1")], { createAnnouncer: () => ({ update() {}, stop: () => events.push("stopped") }) });
    view.ui.render(() => null, {});
    assert.deepEqual(events, ["stopped"]);
});

test("deleting the message in use moves to its neighbor, and Down on the last one to the message box", () => {
    const view = conversation(["1", "2", "3"].map(id => post(id)));
    view.labelled("2").focus();
    view.show({ messages: [post("1"), post("3")] });
    assert.equal(view.label(), "3");
    view.navigators["intercord-messages"].options.onNavigateNextAtEnd();
    assert.equal(editor(view), "Message #general");
    view.dom.document.activeElement = view.dom.body; // A click on empty space.
    view.show({ messages: [post("1")] }); // The row was no longer in use.
    same(view.dom.focused, view.dom.body);
});

test("a dialog opened from a message returns to it", () => {
    const view = conversation(["1", "2"].map(id => post(id)));
    view.labelled("1").focus();
    view.dom.document.activeElement = view.dom.body;
    view.show({ messages: [post("1"), post("2"), post("3")] });
    same(view.dom.focused, view.dom.body);
    view.row("1").restoreFocus();
    view.dom.frame();
    assert.equal(view.label(), "1");
});

test("Tab enters the messages at the newest, at the one in use or, after scrolling away, at one in view", () => {
    const view = conversation(["1", "2"].map(id => post(id)));
    const navigator = view.navigators["intercord-messages"];
    const { entries } = navigator;
    assert.deepEqual(entries, ["ic-message-2"]);
    view.scroll.distance = 900;
    view.scroll.run();
    view.scroll.run();
    view.show({ messages: ["1", "2", "3"].map(id => post(id)) });
    assert.deepEqual(entries, ["ic-message-2", null]);
    view.scroll.distance = 0;
    view.scroll.run();
    assert.deepEqual(entries, ["ic-message-2", null, "ic-message-3"]);
    view.labelled("1").focus();
    view.scroll.distance = 900;
    view.scroll.run();
    view.scroll.distance = 0;
    view.scroll.run();
    view.show({ messages: ["1", "2", "3", "4"].map(id => post(id)) });
    assert.equal(entries.length, 3);
});

test("loading older messages keeps focus on its button", () => {
    let loads = 0;
    const view = conversation([post("1")], {});
    view.show({ loadOlder: () => loads++ });
    const button = view.dom.document.querySelector(".ic-status button");
    button.focus();
    button.props.onClick();
    view.show({ older: "loading" });
    button.props.onClick();
    assert.equal(loads, 1);
    same(view.dom.focused, button);
    assert.equal(button.getAttribute("disabled"), null);
    assert.equal(button.getAttribute("aria-disabled"), "true");
});

test("a forum reply returns to its box, and Down on the last post goes there", async () => {
    const thread = {
        id: "thread-1", channelId: "help", title: "Thread", authorId: alice, tags: [], starterId: "fmsg-1",
        pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at
    };
    const delivery = Promise.withResolvers();
    const down = [];
    const view = mount("ForumThreadView.tsx", "ForumThreadView", {
        RowList: ({ onNavigateNextAtEnd }) => { down.push(onNavigateNextAtEnd); return null; }, forum: {
            forumThread: async () => ({ thread, messages: [{ id: "fmsg-1", authorId: alice, content: "Hi", createdAt: at }] }),
            forumReply: () => delivery.promise
        }
    });
    let draft = { text: "" };
    const show = () => view.ui.render(view.ForumThreadView, {
        limited: undefined, waitSeconds: 0, setLimited() {}, draft, update(change) { draft = change(draft); show(); },
        thread, tags: [], onBack() {}, onUpdated() {}, threadReload: { current() {} },
        room: { address: "host.test", channel: channel("help", "forum"), session: { memberId: alice, visit: "v", check() {} }, revoked: assert.fail, server: { id: "s", origin: "o", members: people, canSend: true } }
    });
    show();
    await view.ui.settle();
    assert.equal(view.label(), "h2");
    down.at(-1)();
    const box = view.labelled("Reply to thread");
    same(view.dom.focused, box);
    box.props.onChange({ target: { value: "Hello" } });
    await view.ui.settle();
    view.dom.document.querySelector("form").props.onSubmit({ preventDefault() {} });
    await view.ui.settle();
    same(view.dom.focused, view.dom.body);
    delivery.resolve({ message: { authorId: alice } });
    await view.ui.settle();
    same(view.dom.focused, box);
});

test("a message's delete dialog and toolbar report back to its list", () => {
    let shift = false, dialog;
    const calls = [];
    const view = mount("DiscordMessage.tsx", "DiscordMessage", {
        DiscordMessage: undefined, getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }),
        findComponentByCodeLazy: () => ({ label, onClick }) => h("button", { "aria-label": label, onClick }),
        findByCodeLazy: code => code === "arguments[0]:window," ? () => shift : () => ({ id: "1" }),
        ChatMessage: ({ intercord }) => intercord.buttons, IconUtils: { getDefaultAvatarURL: () => "" },
        openModal: (render, options) => { dialog = options; }, Popout: () => null
    });
    const show = () => view.ui.render(view.DiscordMessage, {
        ids: { message: () => "1", member: () => "2" }, channel: {}, message: { ...post("1"), authorId: "guest" }, actions: {}, find() {}, groupId: "1",
        restoreFocus() { calls.push("restore"); }, limitTabs() { calls.push("limit"); }
    });
    show();
    assert.deepEqual(calls, ["limit"]);
    shift = true;
    show();
    assert.deepEqual(calls, ["limit", "limit"]);
    view.labelled("DELETE_MESSAGE").props.onClick({});
    dialog.onCloseCallback();
    assert.equal(calls.at(-1), "restore");
});

test("the channel list's keys are bound to Discord's scroller", () => {
    const node = new EventTarget();
    const view = mount("GuildChannels.tsx", "GuildChannels");
    view.bindList(function () { this.setListRef({ getScrollerNode: () => node }); return h("list"); });
    view.ui.render(view.GuildChannels, {
        ids: { category: key => key }, read: { muted: new Set(), unread: new Set(), pinned: new Set() }, selected: "general", select() {}, channels: [channel("general")]
    });
    assert.equal(view.navigators["intercord-channels"].containerProps.ref.current, node);
});

test("a removed channel or member passes focus to its neighbor", () => {
    const view = mount("listNavigator.tsx", "useKeptFocus", { useKeptFocus: undefined });
    const navigator = { containerProps: { ref: { current: null } } };
    const List = ({ keys, rows = keys }) => {
        view.useKeptFocus(navigator, "data-row", keys);
        return [h("div", { ref: navigator.containerProps.ref, "aria-label": "list" }, rows.map(key => h("button", { key, "data-row": key, "aria-label": key }))), h("input", { "aria-label": "other" })];
    };
    const show = (keys, rows) => view.ui.render(List, { keys, rows });
    show(["a", "b", "c"]);
    view.labelled("b").focus();
    show(["a", "c"]);
    assert.equal(view.label(), "c");
    // Between two elements, focus is on body for a moment. Tab must be able to leave.
    view.dom.document.activeElement = view.dom.body;
    show(["a", "c"]);
    view.dom.frame();
    same(view.dom.focused, view.dom.body);
    view.labelled("c").focus();
    show(["a"]);
    assert.equal(view.label(), "a");
    show(["a"], []); // Scrolled out of view, not removed.
    same(view.dom.focused, view.dom.body);
    show(["a", "b"]);
    view.labelled("b").focus();
    show(["a"], []); // Its neighbor is out of view too, so nothing can take focus.
    view.dom.frame();
    show(["a"]);
    view.dom.frame();
    same(view.dom.focused, view.dom.body); // Too late to move someone who has gone on.
    show(["a", "b"]);
    view.labelled("a").focus();
    view.labelled("other").focus();
    show(["b"]);
    assert.equal(view.label(), "other");
});

test("members and channels name their rows for that", () => {
    const seen = [];
    const useKeptFocus = (navigator, attribute, keys) => seen.push([navigator.id, attribute, structuredClone([...keys])]);
    const members = mount("MemberList.tsx", "MemberList", {
        MemberList: undefined, useKeptFocus, findByCodeLazy: () => () => 0, findComponentByCodeLazy: () => "row", MemberRoles: () => null, MemberAvatar: () => null,
        Popout: ({ children }) => children[0]({}, { isShown: false })
    });
    members.bindMemberList(function () { return this.renderRow({ section: 0, row: 1, rowIndex: 1 }); });
    members.ui.render(members.MemberList, { ids: {}, channel: {}, find() {}, people });
    assert.deepEqual(seen, [["intercord-members", "data-ic-member", [alice, bob]]]);
    assert.equal(members.ui.all(({ type }) => type === "row")[0].props["data-ic-member"], bob);
    seen.length = 0;
    const channels = mount("GuildChannels.tsx", "GuildChannels", { useKeptFocus });
    channels.bindList(() => h("list"));
    channels.ui.render(channels.GuildChannels, {
        ids: { category: () => "9" }, read: { muted: new Set(), unread: new Set(), pinned: new Set() }, selected: "general", select() {}, channels: [channel("general"), channel("news")]
    });
    assert.deepEqual(seen, [["intercord-channels", "data-list-item-id",
        ["intercord-channels___9", "intercord-channels___ic-channel-general", "intercord-channels___ic-channel-news"]]]);
});

test("Discord's orientation never reaches a list", () => {
    let given;
    const { ui, RowNavigatorProvider } = mount("listNavigator.tsx", "RowNavigatorProvider", {
        RowNavigatorProvider: undefined, findComponentByCodeLazy: () => ({ navigator }) => { given = navigator; return null; }
    });
    ui.render(RowNavigatorProvider, { navigator: { id: "x", orientation: "vertical" } });
    assert.deepEqual({ ...given }, { id: "x", orientation: undefined });
    const removed = [];
    const popout = mount("MemberRoles.tsx", "MemberRoles", { Dialog: "dialog", Heading: "h3", findComponentByCodeLazy: () => "roles", ErrorBoundary: "div" });
    popout.ui.render(popout.MemberRoles, { ids: { guild: "1", role: id => id }, member: { id: bob, name: "Bob", role: "Staff" }, find() {} });
    const [box] = popout.ui.all(({ props }) => typeof props.ref === "function");
    box.props.ref({ querySelector: () => ({ removeAttribute: name => removed.push(name) }) });
    assert.deepEqual(removed, ["aria-orientation"]);
});

test("a changed Discord list hook leaves plain, working community icons", () => {
    const view = mount("index.tsx", "Icon", {
        __esModule: true, definePluginSettings: () => ({}), default: value => value, OptionType: {}, Tooltip: ({ children }) => children[0]({}),
        useListItem: undefined, findByCodeLazy: () => () => { throw new Error("Not found"); }
    });
    const opened = [];
    view.ui.render(view.Icon, { pin: { name: "Retro", address: "host.test/retro" }, active: false, open: () => opened.push("open") });
    const icon = view.dom.document.querySelector("button");
    icon.focus();
    icon.props.onClick();
    same(view.dom.focused, icon);
    assert.equal(icon.props.tabIndex, undefined);
    assert.deepEqual(opened, ["open"]);
});
