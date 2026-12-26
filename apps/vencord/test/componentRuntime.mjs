import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
export const modules = {};
for (const name of ["attachment", "chat", "directoryRefresh", "draft", "forum", "historySync", "messageKeys", "validation", "viewIds"]) {
    modules["./" + name] = await import("../plugin/" + name + ".ts");
}
hooks.deregister();

const stub = () => {};
const empty = () => null;
const children = props => props.children ?? null;

// Enough of React to mount the real components: state per position and key,
// effects with dependencies, and cleanup on unmount. No DOM is involved.
export function createRuntime() {
    const instances = new Map();
    let current, root, tree, dirty = false;

    function slot(create) {
        const index = current.position++;
        return current.slots[index] ??= create();
    }
    function changed(state, deps) {
        const same = state.deps && deps && deps.length === state.deps.length &&
            deps.every((value, index) => Object.is(value, state.deps[index]));
        state.deps = deps;
        return !same;
    }
    function useState(initial) {
        const state = slot(() => {
            const created = { value: typeof initial === "function" ? initial() : initial };
            created.set = next => {
                const value = typeof next === "function" ? next(created.value) : next;
                if (Object.is(value, created.value)) return;
                created.value = value;
                dirty = true;
            };
            return created;
        });
        return [state.value, state.set];
    }
    function useMemo(make, deps) {
        const state = slot(() => ({}));
        if (changed(state, deps)) state.value = make();
        return state.value;
    }
    function useEffect(run, deps) {
        const state = slot(() => ({}));
        if (changed(state, deps)) current.effects.push(() => {
            state.cleanup?.();
            state.cleanup = run();
        });
    }

    function expand(node, path, seen, effects) {
        if (Array.isArray(node)) return node.map((child, index) => expand(child, path + "/" + (child?.key ?? index), seen, effects));
        if (!node?.type) return node;
        if (typeof node.type !== "function") {
            return { type: node.type, props: node.props, children: expand(node.props.children, path + "/" + node.type, seen, effects) };
        }
        const id = path + "/" + node.type.name + ":" + (node.key ?? "");
        seen.add(id);
        if (!instances.has(id)) instances.set(id, { slots: [] });
        const parent = current;
        const instance = current = instances.get(id);
        Object.assign(instance, { position: 0, effects });
        const output = node.type(node.props);
        current = parent;
        return expand(output, id, seen, effects);
    }
    function flush() {
        for (let pass = 0; dirty; pass++) {
            if (pass === 50) throw new Error("Too many renders");
            dirty = false;
            const seen = new Set(), effects = [];
            tree = expand(root, "", seen, effects);
            for (const [id, { slots }] of instances) if (!seen.has(id)) {
                instances.delete(id);
                for (const state of slots) state.cleanup?.();
            }
            for (const effect of effects) effect();
        }
    }
    function text(node = tree) {
        if (Array.isArray(node)) return node.map(child => text(child ?? "")).join("");
        if (node && typeof node === "object") return text(node.children ?? "");
        return typeof node === "boolean" ? "" : String(node);
    }
    function all(match, node = tree, found = []) {
        if (Array.isArray(node)) for (const child of node) all(match, child ?? "", found);
        else if (node?.type) {
            if (match(node)) found.push(node);
            all(match, node.children ?? "", found);
        }
        return found;
    }
    const createElement = (type, props, ...items) => ({
        type, key: props?.key, props: { ...props, ...items.length && { children: items } }
    });

    return {
        text, all,
        find: name => all(({ props }) => props["aria-label"] === name)[0],
        button: label => all(({ type }) => type === "button").find(node => text(node).trim() === label),
        render(type, props) {
            root = createElement(type, props);
            dirty = true;
            flush();
        },
        async settle() {
            for (let i = 0; i < 15; i++) {
                await setImmediate();
                flush();
            }
        },
        load(file, names, overrides) {
            const source = readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
            const code = ts.transpileModule(source + "\nexport { " + names + " };", {
                fileName: file,
                compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
            }).outputText;
            const Header = Object.assign(props => [props.toolbar, props.children], { Icon: empty, ChannelIcon: empty, Title: children });
            const host = {
                default: children, Button: "button", Clickable: "button", Paragraph: "p", TextInput: "input", Modal: children,
                useState, useMemo, useEffect, useLayoutEffect: useEffect, useRef: value => useMemo(() => ({ current: value }), []),
                findByCodeLazy: code => code === "toolbarClassName:" ? Header : () => ({}),
                findByPropsLazy: () => ({}), findCssClassesLazy: () => ({}),
                findExportedComponentLazy: () => empty, findComponentByCodeLazy: () => empty,
                classes: (...names) => names.filter(Boolean).join(" "), ReactDOM: { createPortal: node => node }, Tooltip: empty,
                ChannelView: ({ header, chat }) => [header, chat], useChannelRecord: () => ({}),
                useReadState: () => ({ markRead: stub, beginDelete: () => stub }),
                GuildSidebar: empty, MemberList: empty, ...overrides
            };
            const exports = {};
            const document = { hidden: false, addEventListener: stub, removeEventListener: stub, getElementById: empty };
            runInNewContext(code, {
                exports, document, crypto, Error, window: { innerWidth: 500 },
                setInterval: stub, clearInterval: stub, setTimeout: stub, clearTimeout: stub,
                require: name => modules[name] ?? host, React: { createElement, Fragment: children }
            });
            return exports;
        }
    };
}
