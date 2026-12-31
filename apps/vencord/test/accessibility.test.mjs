import assert from "node:assert/strict";
import test from "node:test";

import { nativeMessagePatches } from "../plugin/nativeMessage.ts";
import { createRuntime } from "./componentRuntime.mjs";
import { createLoader } from "./pluginLoader.mjs";

const frames = [];
const load = createLoader({ host: {}, globals: { setTimeout, requestAnimationFrame: run => frames.push(run) } });
const { createAnnouncer, spoken } = load("announce.ts");
const { createRowMemory, limitTabStops } = load("rowFocus.ts");
const post = (id, authorId = "ada", content = "Text " + id) => ({ id, authorId, content, createdAt: "2026-01-01T10:00:00.000Z" });

function transcript(messages, overrides = {}) {
    const ui = createRuntime({ globals: { requestAnimationFrame: run => run() } });
    const navigators = {};
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        ScrollerAuto: "scroller", LocaleStore: { locale: "en" }, AccessibilityStore: {}, useStateFromStores: () => 16,
        findComponentByCodeLazy: () => "divider", DiscordMessage: "message", observeReadTail: () => {},
        getUserSettingLazy: () => ({ useSetting: () => true }),
        useRowNavigator(options) {
            navigators[options.id] = options;
            return { setFocus: id => { options.entry = id; }, containerProps: { tabIndex: 0, onKeyDown: options.id, ref: {} } };
        },
        ...overrides
    });
    ui.render(Transcript, {
        ids: { message: (_channel, id) => "wire-" + id }, record: { id: "10" }, channel: { id: "general", name: "general" },
        messages, people: [{ id: "ada", name: "Ada" }], filter: "", find: assert.fail, markRead: assert.fail, older: "idle", loadOlder: assert.fail,
        loadAttachment: assert.fail
    });
    return { ui, navigators };
}

test("message rows form one list with Discord's keys, and nothing else is in it", () => {
    const file = { id: "f", filename: "notes.txt", size: 1, contentType: "text/plain" };
    const { ui, navigators } = transcript([post("1"), { ...post("2"), attachments: [file] }]);
    const [list] = ui.all(({ type }) => type === "ol");
    const rows = list.children.flat();
    assert.deepEqual(rows.map(({ type, props }) => [type, props.id]), [["li", "ic-post-1"], ["li", "ic-post-2"]]);
    assert.equal(list.props["aria-label"], "Messages in general");
    assert.equal(list.props.tabIndex, 0);
    assert.equal(list.props.onKeyDown, "intercord-messages");
    // Tab enters at the newest message, and its row names its attachments.
    assert.equal(navigators["intercord-messages"].entry, "ic-message-wire-2");
    const described = ui.all(({ type }) => type === "message").map(({ props }) => props.attachmentsId);
    assert.deepEqual(described, [undefined, "ic-attachments-2"]);
    assert.equal(ui.find("Attachments").props.id, "ic-attachments-2");
});

test("the message log is not live, and an empty one is no Tab stop", () => {
    const { ui } = transcript([]);
    assert.equal(ui.all(({ props }) => props.role === "log")[0].props["aria-live"], "off");
    assert.equal(ui.all(({ type }) => type === "ol")[0].props.tabIndex, undefined);
});

test("the native row leaves its list item, Tab stop and description to ours", () => {
    const row = '"li",{id:l,className:s.item,"aria-setsize":-1,style:x,children:' +
        "row({...item,onFocus:f,onBlur:b,onContextMenu:m,onKeyDown:k,onClick:c,compact:o,contentOnly:y})})";
    const patched = nativeMessagePatches[0].replacement.reduce((source, { match, replace }) =>
        source.replace(new RegExp(match.source.replaceAll("\\i", "[$\\w]+"), "g"), replace), row);
    const render = new Function("icLocal", "l", "s", "x", "item", "f", "b", "m", "k", "c", "o", "y", "row", "return [" + patched.slice(0, -1) + "]");
    const args = ["id", { item: "class" }, undefined, { tabIndex: -1 }, "focus", "blur", "menu", "keys", "click", false, false, props => props];
    const [tag, props] = render({ describedBy: "quote files" }, ...args);
    assert.equal(tag, "div");
    assert.equal(props["aria-setsize"], undefined);
    assert.equal(props.children.tabIndex, -1);
    assert.equal(props.children["aria-describedby"], "quote files");
    assert.equal(props.children.onKeyDown, undefined);
    const [native, discord] = render(undefined, ...args);
    assert.equal(native, "li");
    assert.equal(discord["aria-setsize"], -1);
    assert.equal(discord.children.onKeyDown, "keys");
});

test("member rows and headings only use what a list allows", () => {
    const ui = createRuntime();
    const list = ui.load("MemberList.tsx", "MemberList", {
        MemberList: undefined, MemberRoles: "roles", MemberAvatar: "avatar", openMemberMenu: assert.fail,
        findComponentByCodeLazy: key => key === "roleId:" ? "group" : "row", findCssClassesLazy: () => ({ selected: "open" }),
        findByCodeLazy: () => () => 0, Popout: ({ children }) => children[0]({ "aria-expanded": true, onClick: "open" }, { isShown: true })
    });
    list.bindMemberList(function () { return [this.renderSection({ section: 0 }), this.renderRow({ section: 0, row: 0, rowIndex: 0 })]; });
    const render = list.MemberList;
    ui.render(render, { ids: {}, channel: {}, find: assert.fail, people: [{ id: "ada", name: "Ada", role: "Staff" }] });
    const [group] = ui.all(({ type }) => type === "group");
    assert.ok(ui.all(({ props, children }) => props.role === "listitem" && [children].flat().includes(group)).length);
    const [row] = ui.all(({ type }) => type === "row");
    assert.equal(row.props["aria-expanded"], undefined);
    assert.equal(row.props.selected, undefined);
    assert.match(row.props.className, /\bopen\b/);
    assert.equal(row.props["aria-haspopup"], "dialog");
});

test("channels join their own list and say their type, unread state and selection", () => {
    const ui = createRuntime();
    let options;
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "GuildChannels", {
        findComponentByCodeLazy: () => "row", Category: "category",
        useRowNavigator(value) { options = value; return { containerProps: { tabIndex: 0, onKeyDown: "keys", ref: {} } }; }
    });
    let context;
    const element = (type, props) => ({ type, props });
    bindList(function () {
        context = this.context;
        return element(({ children }) => children({}), { children: () => element("scroller", {
            innerTag: "ul", children: [0, 1, 2].map(row => this.renderRow({ section: 0, row }))
        }) });
    });
    ui.render(GuildChannels, {
        ids: { category: key => key }, read: { muted: new Set(["quiet"]), unread: new Set(["news", "quiet"]), pinned: new Set() }, selected: "general", select: assert.fail,
        channels: [["general", "text"], ["news", "announcement"], ["quiet", "forum"]].map(([id, type]) => ({ id, type, name: id, category: "All" }))
    });
    assert.deepEqual(ui.all(({ type }) => type === "row").map(({ props }) => [props["aria-label"], props["aria-current"]]), [
        ["general (text channel)", "page"], ["unread, news (announcement channel)", undefined], ["quiet (forum channel)", undefined]
    ]);
    const [{ props: scroller }] = ui.all(({ type }) => type === "scroller");
    assert.deepEqual([scroller.innerTag, scroller.innerRole], ["div", "list"]);
    assert.equal(options.defaultFocused, "ic-channel-general");
    assert.equal(context.tabIndex, 0);
    assert.equal(context.onKeyDown, "keys");
});

test("a channel shows how many messages mention the member, also when muted or in a closed category", () => {
    const ui = createRuntime();
    let toggle;
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "GuildChannels", {
        findComponentByCodeLazy: () => "row", Category(props) { toggle = props.onToggle; return null; }
    });
    bindList(function () {
        const [count] = this.props.guildChannels.getSections();
        return { type: ({ children }) => children({}), props: { children: () => ({ type: "scroller", props: {
            children: [this.renderSection({ section: 0 }), Array.from({ length: count }, (_, row) => this.renderRow({ section: 0, row }))]
        } }) } };
    });
    const show = mentions => {
        ui.render(GuildChannels, {
            ids: { category: key => key }, selected: "general", select: assert.fail,
            read: { muted: new Set(["quiet", "calm"]), unread: new Set(["news", "quiet"]), pinned: new Set(), hideMuted: true, mentions },
            channels: ["general", "news", "quiet", "calm", "lobby"].map(id => ({ id, type: "text", name: id, category: "All" }))
        });
        return ui.all(({ type }) => type === "row").map(({ props }) => {
            const badge = [props.trailing].flat(5).flatMap(node => [node?.props?.children ?? node].flat(5)).find(node => node?.props?.className === "ic-mention-count");
            return [props["aria-label"], badge && [badge.props.children].flat().join("")];
        });
    };
    const mentions = new Map([["news", 1], ["quiet", 100]]);
    assert.deepEqual(show(mentions), [["general (text channel)", undefined], ["1 mention, news (text channel)", "1"],
        ["99+ mentions, quiet (text channel)", "99+"], ["lobby (text channel)", undefined]]);
    assert.deepEqual(show(undefined).map(([name]) => name), ["general (text channel)", "unread, news (text channel)", "lobby (text channel)"]);
    toggle();
    assert.deepEqual(show(mentions).map(([name]) => name), ["general (text channel)", "1 mention, news (text channel)", "99+ mentions, quiet (text channel)"]);
});

test("the channel overlay forwards current-page state to the focus target", () => {
    const { channelCurrentPatch } = createRuntime().load("GuildChannels.tsx", "channelCurrentPatch");
    const { match, replace } = channelCurrentPatch.replacement;
    const source = 'e=>{let{id,showUnread:s=!1,ref:r,"aria-label":name,...rest}=e;' +
        'const keys={tabIndex:-1};return {buttonProps:{...keys,id:id,role:"button"}}}';
    const row = new Function("return " + source.replace(new RegExp(match.source.replaceAll("\\i", "[$\\w]+")), replace))();
    assert.equal(row({ id: "general", "aria-current": "page" }).buttonProps["aria-current"], "page");
    assert.equal(row({ id: "news" }).buttonProps["aria-current"], undefined);
});

function announcements() {
    const said = [], timers = [];
    const announcer = createAnnouncer(text => said.push(text), run => timers.push(run));
    const update = (...messages) => announcer.update(messages, "me", id => ({ ada: "Ada" })[id]);
    return { said, update, announcer, pass: () => { for (const run of timers.splice(0)) run(); }, pending: () => timers.length };
}

test("a burst of new messages becomes one count, not a queue", () => {
    const { said, update, pass, pending } = announcements();
    const all = [post("1")];
    update(...all);
    for (let id = 2; id < 40; id++) update(...all, ...[post(String(id))].map(message => (all.push(message), message)));
    assert.deepEqual(said, ["Ada: Text 2"]);
    pass();
    assert.deepEqual(said, ["Ada: Text 2", "37 new messages"]);
    pass();
    assert.equal(pending(), 0);
    update(...all, post("40"));
    assert.equal(said.at(-1), "Ada: Text 40");
});

test("history, edits, deletions and the reader's own posts stay silent", () => {
    const { said, update, announcer, pass } = announcements();
    update(post("3"), post("4"));
    update(post("1"), post("2"), post("3"), post("4")); // An older page.
    update(post("3"), post("4", "ada", "Edited"));
    update(post("3")); // The tail was deleted.
    update(post("3"), post("5", "me"));
    update(post("8"), post("9")); // The view reset to another page.
    assert.deepEqual(said, []);
    update(post("8"), post("9"), { ...post("10", "gone", ""), attachments: [{}, {}] });
    update(post("8"), post("9"), post("10", "gone", ""), post("11", "ada", "x".repeat(300)));
    assert.deepEqual(said, ["Unknown member: 2 attachments"]);
    announcer.stop();
    pass();
    assert.equal(said.length, 1);
});

test("the first message of an empty channel is announced", () => {
    const { said, update } = announcements();
    update();
    update(post("1"));
    assert.deepEqual(said, ["Ada: Text 1"]);
});

// Just enough of a list: each row has an article and one more control.
function page(ids) {
    const body = {}, document = { body, activeElement: body, querySelector: () => document.dialog };
    const node = name => ({ name, tabIndex: 0, focus() { document.activeElement = this; } });
    const list = { isConnected: true, ownerDocument: document, closest: () => ({ querySelector: () => composer }), contains: target => list.children.some(row => row.contains(target)) };
    const composer = node("composer");
    const row = id => {
        const article = node(id), author = node(id + " author");
        return {
            id, article, author, contains: target => target === article || target === author,
            querySelector: selector => selector === '[role="article"]' || document.current === id ? article : null,
            querySelectorAll: () => [author]
        };
    };
    list.children = ids.map(row);
    return { document, body, list, composer };
}

test("deleting the row in use moves to its neighbor, then to the message box", () => {
    const { document, body, list, composer } = page(["a", "b", "c"]);
    const memory = createRowMemory();
    const remove = id => {
        memory.focused(list, list.children.find(row => row.id === id).article);
        list.children = list.children.filter(row => row.id !== id);
        document.activeElement = body;
        memory.restore(list);
        return document.activeElement.name;
    };
    assert.equal(remove("b"), "c");
    assert.equal(remove("c"), "a");
    assert.equal(remove("a"), composer.name);
});

test("a closed dialog returns to its row, but focus that moved elsewhere stays", () => {
    const { document, body, list } = page(["a", "b"]);
    const memory = createRowMemory();
    const [row] = list.children;
    const dialog = { closest: () => dialog }, search = { closest: () => null };
    memory.focused(list, row.article);
    memory.left(list, dialog);
    document.activeElement = dialog;
    memory.restore(list, true);
    assert.equal(document.activeElement, dialog);
    document.activeElement = body;
    memory.restore(list); // A new message arrives after a click on empty space.
    assert.equal(document.activeElement, body);
    memory.restore(list, true);
    assert.equal(document.activeElement, row.article);
    memory.left(list, search);
    document.activeElement = body;
    memory.restore(list, true);
    assert.equal(document.activeElement, body);
});

test("a confirmed delete waits for its dialog to close", () => {
    const { document, body, list } = page(["a", "b"]);
    const memory = createRowMemory();
    memory.focused(list, list.children[0].article);
    list.children.shift();
    document.dialog = {};
    memory.afterDialog(list);
    for (let i = 0; i < 3; i++) frames.shift()();
    assert.equal(document.activeElement, body); // The dialog would take focus back.
    document.dialog = null;
    frames.shift()();
    assert.equal(document.activeElement.name, "b");
    assert.equal(frames.length, 0);
});

test("only the current row's controls can be reached with Tab", () => {
    const { document, list } = page(["a", "b", "c"]);
    const stops = () => list.children.map(({ author }) => author.tabIndex);
    limitTabStops(list);
    assert.deepEqual(stops(), [-1, -1, -1]);
    list.children[1].article.focus();
    limitTabStops(list);
    assert.deepEqual(stops(), [-1, 0, -1]);
    // Focus is elsewhere, and the list remembers its row.
    document.activeElement = {};
    document.current = "c";
    limitTabStops(list);
    assert.deepEqual(stops(), [-1, -1, 0]);
});

test("going back from a thread returns to it, and threads are one named list", async () => {
    const stamp = "2026-01-02T03:04:05.000Z", author = "m_" + "A".repeat(43);
    const thread = number => ({
        id: "thread-" + number, channelId: "help", title: "Thread " + number, authorId: author, tags: [], starterId: "fmsg-" + number * 10,
        pinned: false, locked: false, archived: false, visibility: "public", createdAt: stamp, activityAt: stamp
    });
    const starter = number => ({ id: "fmsg-" + number * 10, authorId: author, content: "Details", createdAt: stamp });
    const focused = [], dom = { body: {}, activeElement: undefined };
    const threads = { querySelectorAll: () => [1, 2].map(number => ({ focus: () => focused.push("thread-" + number) })) };
    const heading = { closest: () => heading, hasAttribute: () => true, focus: () => focused.push("heading") };
    const ui = createRuntime({
        globals: { document: dom },
        commit(tree, all) {
            for (const { type, props } of all(({ props }) => props.ref)) {
                const node = type === "ol" ? threads : type === "h2" ? heading : null;
                if (typeof props.ref === "function") props.ref(node);
                else props.ref.current = node;
            }
        }
    });
    const ForumConversation = ui.drafted(ui.load("ForumConversation.tsx", "ForumConversation", {
        forum: {
            forumList: async () => ({ threads: [1, 2].map(number => ({ thread: thread(number), starter: starter(number) })), nextCursor: null }),
            forumThread: async () => ({ thread: thread(2), messages: [starter(2)] })
        }
    }).ForumConversation);
    const channel = { id: "help", name: "Help", type: "forum", canPost: false, canModerate: false, forum: { tags: [] } };
    ui.render(ForumConversation, { expanded: false, toggle() {}, room: {
        ids: {}, address: "host.test", channel, session: { visit: "visit", memberId: author, check() {} }, revoked: assert.fail,
        server: { id: "retro", origin: "https://host.test", canSend: true, members: [{ id: author, name: "Alice" }] }
    } });
    // Discord's list hook misses a list that appears after it, so it may only mount with the list.
    assert.equal(ui.find("Threads"), undefined);
    await ui.settle();
    assert.deepEqual([ui.find("Threads").type, ui.find("Threads").props.id], ["ol", "intercord-threads"]);
    ui.all(({ props }) => props.className === "ic-forum-thread")[1].props.onClick();
    await ui.settle();
    assert.deepEqual(focused, ["heading"]);
    const [post] = ui.all(({ props }) => props.role === "article");
    assert.equal(post.props["aria-labelledby"], "ic-thread-post-fmsg-20-author ic-thread-post-fmsg-20-time ic-thread-post-fmsg-20-text");
    ui.button("Back to threads").props.onClick();
    await ui.settle();
    assert.deepEqual(focused, ["heading", "thread-2"]);
});

test("Discord's rail arrows include a community", () => {
    const ui = createRuntime();
    const joined = [];
    const { Icon } = ui.load("index.tsx", "Icon", {
        __esModule: true, definePluginSettings: () => ({}), default: value => value, OptionType: {}, Tooltip: ({ children }) => children[0]({}),
        useRailItem(id) { return { role: "treeitem", tabIndex: -1, "data-list-item-id": "guildsnav___" + id, onFocus: () => joined.push(id) }; }
    });
    ui.render(Icon, { pin: { name: "Retro", address: "host.test/retro" }, active: true, open: assert.fail });
    const { props } = ui.all(({ type }) => type === "button")[0];
    assert.equal(props["data-list-item-id"], "guildsnav___intercord-host.test/retro");
    assert.equal(props.tabIndex, -1);
    // Escape and Back find the open community by this state, which a tree item may not have.
    assert.equal(props.role, "treeitem");
    assert.equal(props["aria-selected"], true);
    props.onFocus();
    assert.deepEqual(joined, ["intercord-host.test/retro"]);
});

test("an announcement is built when it is spoken and hides what the row hides", () => {
    const { said, update, pass } = announcements();
    const all = [post("1"), post("2")];
    update(all[0]);
    update(...all);
    update(...all, post("3"), post("4"));
    update(...all, post("4", "ada", "Edited")); // One was deleted while waiting, the other edited.
    pass();
    assert.deepEqual(said, ["Ada: Text 2", "Ada: Edited"]);
    update(...all, post("5")); // The spoken message is gone, so its text leaves the page too.
    assert.equal(said.at(-1), "");
    update(...all);
    pass();
    update(...all, post("6"));
    assert.equal(said.at(-1), "Ada: Text 6");
    for (const [content, text] of [
        ["The killer is ||the butler||", "The killer is spoiler"], ["||**a**\nb|| and ||c||", "spoiler and spoiler"],
        ["<@123> <@!1> <@&2> <#3> <a:pog:4>", "mention mention mention mention pog"], ["**bold** _it_ ~~no~~ `x`", "bold it no x"],
        ["## Title\n> quote", "Title\nquote"], ["[site](https://a.test/b) https://c.test/d", "site link"],
        ["snake_case_name 2 * 3 * 4", "snake_case_name 2 * 3 * 4"], ["```js\ncode```", "code"], ["x".repeat(300), "x".repeat(200) + "…"]
    ]) assert.equal(spoken({ content }), text);
    assert.equal(spoken({ content: "Which **one**?", poll: {} }), "Which **one**?, poll", "a question has no markup");
});

test("a channel the member lost is not read out", () => {
    const { said, announcer, pass, update } = announcements();
    update(post("1"));
    update(post("1"), post("2"));
    update(post("1"), post("2"), post("3"));
    announcer.update(undefined, "me", () => "Ada");
    pass();
    assert.deepEqual(said, ["Ada: Text 2", ""]);
});

test("a list that loads late gets its keys when it appears", () => {
    const bound = [], ref = { current: null }, listRef = { current: null };
    const ui = createRuntime({ commit: (tree, all) => { for (const { props } of all(({ props }) => typeof props.ref === "function")) props.ref("list"); } });
    const { RowList } = ui.load("listNavigator.tsx", "RowList", {
        RowList: undefined, useCallback: run => run, useStateFromStores: () => true, findComponentByCodeLazy: () => ({ children }) => children,
        findByCodeLazy: () => options => {
            bound.push(options.id);
            return { containerProps: { tabIndex: 0, onKeyDown: "keys", ref } };
        }
    });
    ui.render(() => null, {});
    assert.deepEqual(bound, []);
    ui.render(RowList, { id: "threads", label: "Threads", className: "rows", listRef, children: ["row"] });
    assert.deepEqual(bound, ["threads"]);
    assert.deepEqual([ref.current, listRef.current], ["list", "list"]);
    assert.equal(ui.find("Threads").props.onKeyDown, "keys");
    ui.render(RowList, { id: "threads", label: "Threads", className: "rows", children: [] });
    assert.equal(ui.find("Threads").props.tabIndex, undefined);
});
