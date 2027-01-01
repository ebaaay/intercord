// A community with onboarding: a host with real revisions, and the real screens on it.
import assert from "node:assert/strict";

import { createRuntime } from "./componentRuntime.mjs";

export const alice = "m_" + "A".repeat(43);
// The host's number of a channel. Here it only has to differ from the ID.
export const number = id => String(100 + ["welcome", "general", "arcade", "music", "lounge", "forum", "secret"].indexOf(id));
export const channel = (id, more) => ({ id, number: number(id), name: id, category: "Text", categoryId: "text", topic: "", type: "text", canSend: true, ...more });
export const channels = [channel("welcome"), channel("general"), channel("arcade", { categoryId: "fun", category: "Fun", topic: "Coin-op" }),
    channel("music", { categoryId: "fun", category: "Fun" }), channel("lounge", { categoryId: "calls", category: "Calls", type: "voice", canConnect: true, canSpeak: true })];
export const categories = [{ id: "text", name: "Text" }, { id: "fun", name: "Fun" }, { id: "calls", name: "Calls" }, { id: "empty", name: "Empty" }];
const answer = (id, title, ...shown) => ({ id, title, channels: shown.map(number) });
export const games = { id: "90", title: "What do you play?", menu: false, single: true, required: true, joining: true, answers: [answer("91", "Arcade", "arcade"), answer("92", "Nothing", "general")] };
export const sounds = { id: "80", title: "What do you hear?", menu: false, single: false, required: false, joining: true, answers: [answer("81", "Chiptunes", "music"), answer("82", "People", "lounge")] };
export const extra = { id: "70", title: "Anything else?", menu: false, single: false, required: false, joining: false, answers: [answer("71", "Music", "music")] };
export const setup = { enabled: true, defaults: [number("welcome")], questions: [games, sounds, extra], revision: 4 };
export const newcomer = { enabled: true, pending: true, answers: [], added: [], removed: [], all: false, channels: [number("welcome")], revision: 0, of: 4 };
export const before = { ...newcomer, pending: false, channels: null };
export const answered = { ...newcomer, pending: false, revision: 1, answers: ["91"], channels: [number("welcome"), number("arcade")] };

// `next` answers the next requests instead. `own` and `setup` can be replaced.
export function createHost(own = newcomer, asked = setup) {
    const host = {
        own, setup: asked, next: [], calls: [], sent: () => host.calls.filter(({ action }) => action !== "read"),
        async onboarding(action) {
            host.calls.push(structuredClone(action));
            const other = host.next.shift();
            if (other) return typeof other === "function" ? other(action) : other;
            if (action.action === "read") return structuredClone({ state: "read", onboarding: host.setup, own: host.own });
            if (action.revision !== (action.action === "save" ? host.setup : host.own).revision || action.of !== undefined && action.of !== host.setup.revision) return { state: "conflict" };
            if (action.action === "save") {
                host.setup = { ...host.setup, ...structuredClone(action.setup), revision: host.setup.revision + 1 };
                return structuredClone({ state: "saved", onboarding: host.setup });
            }
            // From the view's own realm, whose arrays are no arrays here.
            const wishes = structuredClone(action.wishes), { answers, added, removed, all } = wishes;
            const chosen = host.setup.questions.flatMap(question => question.answers).filter(({ id }) => answers.includes(id)).flatMap(one => one.channels);
            const list = [...new Set([...host.setup.defaults, ...chosen, ...added])].filter(one => !removed.includes(one)).sort();
            host.own = { ...host.own, ...wishes, pending: false, revision: host.own.revision + 1, channels: all ? null : list };
            return structuredClone({ state: "answered", own: host.own });
        }
    };
    return host;
}

// The whole community view. Only Discord, the channel list and the transcript are stand-ins.
export async function openCommunity(host, { address = "host.test", capability = { guildId: "9" }, more, globals, stubs, visit = "now", wait = true, commit } = {}) {
    const ui = createRuntime({ globals, commit }), shown = {}, badges = [], notices = [];
    const state = { channels, unread: new Set(), mentions: new Map() };
    const session = {
        visit, memberId: alice, domain: "host.test", origin: "https://host.test", id: "retro", check() {}, disconnect: assert.fail, renamed() {},
        onboarding: action => host.onboarding(action)
    };
    const directory = () => ({
        id: "retro", origin: "https://host.test", domain: "host.test", name: "Retro", canSend: true, memberId: alice, members: [{ id: alice, name: "Alice" }],
        channels: state.channels, categories, ...capability && { onboarding: capability }, ...more
    });
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => directory() }, discordText: (_hash, english) => english,
        FormSwitch: ({ title, value, disabled, onChange }) => ({ type: "switch", props: { title, value, disabled, onChange, children: [title] } }),
        GuildSidebar: ({ list }) => list ?? null, GuildChannels: props => { shown.list = props; return ui.element("channels"); },
        Conversation: props => { shown.text = props.room.channel.id; return ui.element("transcript"); }, VoiceConversation: props => { shown.text = props.room.channel.id; return ui.element("transcript"); },
        joinVoice() {}, setUnreadBadge: (...args) => badges.push(args), focusView() {}, focusHeading() {}, PageTitle: ({ subsection }) => { shown.title = subsection; return null; },
        useReadState: () => ({ loaded: true, unread: state.unread, mentions: state.mentions, muted: new Set(), pinned: new Set(), markRead() {}, beginDelete: () => () => {} }),
        directoryLive: { watchDirectory: () => new Promise(resolve => notices.push(resolve)), nextDirectoryUpdate: () => new Promise(resolve => notices.push(resolve)), unwatchDirectory() {} },
        createDirectoryRefresh: (_source, _load, apply) => ({ refresh: () => apply(directory(), directory()), stop() {} }), reconcileDirectory: (_started, _server, next) => next,
        ...typeof stubs === "function" ? stubs(ui) : stubs
    });
    ui.render(Session, { reads: new Map(), address, accountId: "1", sidebar: {}, session });
    if (wait) await ui.settle();
    const run = async work => { work(); await ui.settle(); };
    const input = title => ui.all(({ props }) => props.className === "ic-answer").find(node => ui.text(node).startsWith(title));
    return {
        ui, shown, state, badges, run,
        listed: () => shown.list.listed && [...shown.list.listed],
        notice: () => run(() => notices.shift()("catalog")),
        open: id => run(() => shown.list.select(shown.list.channels.find(one => one.id === id))),
        browse: () => run(() => shown.list.browse.open()),
        press: label => run(() => ui.button(label).props.onClick()),
        choose: title => run(() => ui.all(({ type }) => type === "input", input(title))[0].props.onChange()),
        chosen: () => ui.all(({ props }) => props.className === "ic-answer").filter(node => ui.all(({ props }) => props.checked, node).length).map(node => ui.text(node)),
        switches: () => Object.fromEntries(ui.all(({ type }) => type === "switch").map(node => [ui.text(node), node.props.value])),
        toggle: (title, at = 0) => run(() => { const { props } = ui.all(({ type }) => type === "switch").filter(node => ui.text(node) === title)[at]; if (!props.disabled) props.onChange(!props.value); })
    };
}
