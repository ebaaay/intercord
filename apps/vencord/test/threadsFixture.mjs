import assert from "node:assert/strict";

import { createRuntime, modules } from "./componentRuntime.mjs";

export const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43), time = "2026-12-01T12:00:00.000Z";
export const thread = (number, more) => ({
    id: "thread-" + number, channelId: "general", title: "Repairs " + number, authorId: alice, tags: [], starterId: "fmsg-1", pinned: false, locked: false,
    archived: false, visibility: "private", ...more?.visibility !== "public" && { invitable: true }, createdAt: time, activityAt: time, ...more
});
export const message = (number, content = "Text " + number, authorId = alice) => ({ id: "fmsg-" + number, authorId, content, createdAt: time });
export const page = (about, replies = [], nextCursor = null) => ({ thread: about, starter: message(1, "Only for us"), messages: replies, nextCursor });
export const refused = new Error("Error invoking remote method: Error: Unexpected HTTP status 403");

// The parts of Discord are plain elements here, and the message box sends as the real one does.
export function threads({ server, session, room: more, channel, answers = {}, stubs } = {}) {
    let clock = 0;
    const timers = new Set(), once = new Map();
    const document = { hidden: false, activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
    document.body = document.activeElement;
    const ui = createRuntime({ globals: { Date, document, performance: { now: () => clock },
            setInterval: (run, ms) => { const timer = { run, ms }; timers.add(timer); return timer; }, clearInterval: timer => timers.delete(timer),
            setTimeout: (run, ms) => { const key = {}; once.set(key, { run, ms }); return key; }, clearTimeout: key => once.delete(key) } }), { element } = ui;
    const calls = [], toasts = [], watching = [];
    const lists = { private: [], public: [], "private-older": [], "public-older": [] };
    const call = (name, fallback) => async (...args) => {
        // Without the address, origin, community and channel that all of them begin with.
        calls.push(structuredClone([name, ...args.slice(4)]));
        const answer = answers[name] ?? fallback;
        return structuredClone(await (typeof answer === "function" ? answer(...args.slice(4)) : answer));
    };
    const next = () => new Promise(resolve => watching.push(resolve));
    const api = {
        forumList: call("list", (_visit, { visibility, archived }) => ({
            threads: lists[visibility + (archived ? "-older" : "")].map(thread => ({ thread, starter: message(1, "Only for us", thread.authorId) })), nextCursor: null
        })),
        forumThread: call("read"), forumPost: call("post"), forumReply: call("reply"), forumUpdate: call("update")
    };
    const native = {
        watchThread: (_key, id) => { calls.push(["watch", id]); return next(); }, nextThread: next, unwatchThread: async (_key, id) => { calls.push(["unwatch", id]); },
        threadMembers: call("members", { members: [], canAdd: false, canRemove: false }),
        threadMembership: call("membership"), threadMember: call("change"), threadLeave: call("leave")
    };
    const state = { lost: 0, menus: 0 };
    const { TextChannel } = ui.load("TextChannel.tsx", "TextChannel", {
        forum: api, privateThreads: native, showToast: ({ text }) => toasts.push(text), ChannelView: ({ header, members, chat }) => [header, members, chat],
        Header: Object.assign(({ toolbar, children }) => [toolbar, children], {
            Icon: ({ tooltip, onClick }) => element("button", { "aria-label": tooltip, onClick }), ChannelIcon: () => null, Title: ({ children }) => children
        }),
        Popout: Object.assign(({ shouldShow, renderPopout, children }) => [shouldShow && renderPopout({ closePopout() {} }), [children].flat()[0]({}, {})], { Animation: {} }),
        Menu: Object.assign({}, {
            Menu: ({ children }) => children, MenuGroup: ({ children }) => children,
            MenuItem: ({ label, action, children }) => children ? element("div", { role: "group", "aria-label": label }, children) : element("button", { onClick: action }, label),
            MenuRadioItem: ({ label, checked, action }) => element("button", { "aria-checked": checked, onClick: action }, label),
            MenuCheckboxItem: ({ label, checked, action }) => element("button", { "aria-checked": checked, onClick: action }, label)
        }),
        findComponentByCodeLazy: () => ({ label, checked, onChange }) => element("button", { "aria-checked": checked, onClick: () => onChange(!checked) }, label),
        ContextMenuApi: { closeContextMenu() { state.menus++; } },
        focusView() {}, escapeFirst: () => () => {}, Announcements: ({ messages }) => element("p", { "aria-label": "announced" }, messages?.map(({ id }) => id).join() ?? ""),
        Conversation: ({ threads }) => [element("p", {}, "The channel"), threads],
        MemberList: ({ people }) => element("p", { "aria-label": "people" }, people.map(({ name }) => name).join()),
        Transcript: ({ messages, loadOlder, older }) => [element("p", { "aria-label": "messages" }, messages.map(({ content }) => content).join("|")),
            loadOlder && element("button", { onClick: () => loadOlder(() => {}) }, "older " + older)],
        Composer: ({ draft, update, send, check, place }) => [
            element("textarea", { "aria-label": place, value: draft.text, onChange: text => update(old => modules["./draft"].changeDraft(old, text)) }),
            element("button", { onClick: () => check?.() !== false && modules["./draft"].deliverDraft(draft, update, send) }, "send"),
            draft.failedNonce && element("p", { "aria-label": "failed" }, draft.refused ? "refused" : "unclear")
        ],
        ...typeof stubs === "function" ? stubs(ui) : stubs
    });
    const room = {
        address: "community.test", channel: { id: "general", name: "general", type: "text", canSend: true, ...channel }, liveKey: "live",
        ids: { channel: String, category: String, guild: "1" }, forumRefresh: { current() {} }, covered: { current: false }, revoked() { state.lost++; },
        session: { visit: "visit", memberId: alice, check() {}, disconnect: assert.fail, ...session },
        server: { origin: "https://community.test", id: "retro", canSend: true, ownerId: bob, privateThreads: { version: 1 }, privateThreadNotices: { version: 1 },
            members: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }], ...server }, ...more
    };
    const render = change => ui.render(TextChannel, { room: { ...room, ...change }, expanded: true, toggle() {}, draft: { text: "" }, update() {}, markRead() {} });
    const press = async label => {
        const node = ui.button(label) ?? ui.all(({ type, props }) => type === "button" && props["aria-label"] === label)[0];
        assert.ok(node, "There must be a button " + label);
        node.props.onClick?.({ preventDefault() {}, stopPropagation() {} });
        await ui.settle();
    };
    render();
    return {
        ui, room, render, press, calls, toasts, lists, answers, state, watching, document,
        has: label => !!ui.button(label) || ui.all(({ type, props }) => type === "button" && props["aria-label"] === label).length > 0,
        read: label => ui.text(ui.find(label) ?? ""),
        text: label => { const node = ui.find(label); return node && ui.text(node); },
        async open(row) {
            await press("Threads");
            const node = ui.all(({ type, props }) => type === "button" && props.className === "ic-thread-row").find(node => ui.text(node).includes(row.title));
            assert.ok(node, "The list must show " + row.title);
            node.props.onClick();
            await ui.settle();
        },
        async write(label, text) {
            ui.find(label).props.onChange(text);
            await ui.settle();
        },
        async notice(value) {
            watching.pop()(value);
            await ui.settle();
        },
        // What runs every so many milliseconds runs once.
        async every(ms) {
            for (const timer of timers) if (timer.ms === ms) timer.run();
            await ui.settle();
        },
        // The reads that wait for a time, with how long they wait.
        waits: () => [...once.values()].map(({ ms }) => ms).sort((a, b) => a - b),
        async due(ms) {
            for (const [key, timer] of once) if (timer.ms === ms) {
                once.delete(key);
                timer.run();
            }
            await ui.settle();
        },
        async refresh(idle) {
            room.forumRefresh.current(idle);
            await ui.settle();
        },
        pass: ms => { clock += ms; }
    };
}
