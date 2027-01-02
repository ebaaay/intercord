/* global window, document */
// The plugin's own screens of a call, in the test page. Discord's components are plain elements here, and a few lines
// stand in for React, so this shows that the buttons and the list work and not what they look like in Discord.
import { readFile } from "node:fs/promises";
import ts from "typescript";

const FILES = ["VoicePanel.tsx", "VoiceConversation.tsx", "VoicePeople.tsx", "VoiceControl.tsx", "PictureControls.tsx", "VideoGrid.tsx", "pictureScreen.ts", "voiceJoin.ts", "voiceReturn.ts", "voiceScreen.ts", "voiceCall.ts"];

/** The screens as CommonJS by module name. */
export async function screenModules() {
    return Object.fromEntries(await Promise.all(FILES.map(async file => {
        const source = await readFile(new URL(`../../../apps/vencord/plugin/${file}`, import.meta.url), "utf8");
        const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React } });
        return ["./" + file.replace(/\.tsx?$/, ""), outputText];
    })));
}

/** Runs in the page. `voice` is the call of the window. */
export function installScreens(sources, voice, { channel, members }) {
    const children = props => props.children;
    const React = {
        Fragment: children, createElement: (type, props, ...items) => ({ type, props: { ...props, ...items.length && { children: items } } }),
        useSyncExternalStore: (_subscribe, read) => read()
    };
    const discord = { call: null, listeners: new Set() };
    const Header = Object.assign(children, { Icon: () => null, ChannelIcon: () => null, Title: children });
    const stubs = {
        React, Header, chat: {}, Button: "button", ChannelView: ({ header, chat }) => [header, chat], useChannelRecord: () => ({}), MemberList: () => null,
        silentInDiscord: () => false, useLayoutEffect: run => { run(); }, useRef: () => ({ current: null }), findExportedComponentLazy: () => () => null, MemberAvatar: () => null,
        classes: (...names) => names.filter(Boolean).join(" "), Tooltip: props => props.children[0]({}), showToast: toast => { window.voiceScreens.toast = toast.text; },
        SelectedChannelStore: {
            getVoiceChannelId: () => discord.call, addChangeListener: run => discord.listeners.add(run), removeChangeListener: run => discord.listeners.delete(run)
        }
    };
    const loaded = { "./voice": { voice } };
    function load(name) {
        if (loaded[name]) return loaded[name];
        if (!sources[name]) return stubs;
        const exports = loaded[name] = {};
        new Function("exports", "require", "React", sources[name])(exports, load, React);
        return exports;
    }
    const { VoicePanel } = load("./VoicePanel"), { VoiceConversation } = load("./VoiceConversation"), { joinVoice } = load("./voiceJoin");

    function draw(node) {
        if (Array.isArray(node)) return node.flatMap(draw);
        if (node === null || node === undefined || typeof node === "boolean") return [];
        if (typeof node !== "object") return [String(node)];
        const { type, props } = node;
        if (typeof type === "function") return draw(type(props));
        const element = document.createElement(type);
        if (props.onClick) element.addEventListener("click", props.onClick);
        for (const name of ["aria-label", "role", "className"]) if (props[name]) element.setAttribute(name === "className" ? "class" : name, props[name]);
        element.append(...draw(props.children));
        return [element];
    }
    const panel = document.body.appendChild(document.createElement("aside")), view = document.body.appendChild(document.createElement("main"));
    const server = { members, voiceChat: {} };
    const place = { visit: "", accountId: "", address: "", channelId: channel.id, channelName: channel.name, communityName: "voice-it" };
    let open = true, seat = "publish";
    function refresh() {
        panel.replaceChildren(...draw(React.createElement(VoicePanel)));
        view.replaceChildren(...open ? draw(React.createElement(VoiceConversation, {
            room: { channel, server, ids: {}, session: {}, address: "" }, accountId: "", join: () => joinVoice(place, seat)
        })) : []);
    }
    voice.subscribe(refresh);
    refresh();
    window.voiceScreens = {
        press(where, label) {
            const button = [...{ panel, view }[where].querySelectorAll("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === label);
            if (!button) throw new Error(`no "${label}" in the ${where}: ${{ panel, view }[where].textContent}`);
            button.click();
        },
        text: where => ({ panel, view })[where].textContent,
        people: () => [...view.querySelectorAll("li")].map(item => ({ text: item.textContent, ring: item.classList.contains("ic-voice-speaking") })),
        /** The view of another channel, for somebody who may speak there or only listen. */
        open(id, wanted = "publish") {
            seat = wanted;
            Object.assign(channel, { id, name: id, canSpeak: seat === "publish" });
            Object.assign(place, { channelId: id, channelName: id });
            refresh();
        },
        show(shown) { open = shown; refresh(); },
        know(list) { server.members = list; refresh(); },
        discordCall(id) { discord.call = id; for (const run of [...discord.listeners]) run(); }
    };
}
