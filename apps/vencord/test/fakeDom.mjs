// A small DOM for createRuntime, so that components can move real focus. Each host
// element keeps its node between renders, and removing the focused one drops focus
// to body, as a browser does. Selectors cover what the plugin uses and no more.
function matches(node, compound) {
    for (const part of compound.match(/^[a-z]\w*|[.#][\w-]+|\[[^\]]+\]|:\w+/g)) {
        if (part[0] === ".") { if (!node.className.split(" ").includes(part.slice(1))) return false; }
        else if (part[0] === "#") { if (node.id !== part.slice(1)) return false; }
        else if (part[0] === "[") {
            const [, name, value] = part.match(/^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/);
            const actual = node.getAttribute(name);
            if (actual === null || value !== undefined && actual !== value) return false;
        } else if (part === ":enabled" || part === ":disabled") { if (!!node.props.disabled === (part === ":enabled")) return false; }
        else if (part[0] === ":") throw new Error("Unsupported selector " + part);
        else if (node.type !== part) return false;
    }
    return true;
}
function selects(node, selector) {
    return selector.split(",").some(one => {
        const parts = one.trim().split(/ (?![^[]*\])/);
        if (!matches(node, parts.pop())) return false;
        for (let up = node.parent; parts.length; up = up.parent) {
            if (!up) return false;
            if (matches(up, parts.at(-1))) parts.pop();
        }
        return true;
    });
}

let serials = 0;
class Node {
    constructor(type, document) {
        // A failed assertion prints every enumerable field. Through these it would
        // print the whole document again and again, until the memory is full. The
        // number keeps two nodes different for deepEqual.
        const hidden = { type, ownerDocument: document, parent: undefined, props: {}, children: [], nodes: new Map(), listeners: [], changed: {}, set: {} };
        for (const [name, value] of Object.entries(hidden)) Object.defineProperty(this, name, { value, writable: true });
        this.serial = serials++;
    }
    describe() { return `<${this.type} ${this.getAttribute("aria-label") ?? this.className}>`; }
    get id() { return this.props.id ?? ""; }
    get className() { return this.props.className ?? ""; }
    get isConnected() { return this === this.ownerDocument.body || !!this.parent?.isConnected; }
    get tabIndex() { return this.changed.tabIndex ?? this.props.tabIndex ?? -1; }
    set tabIndex(value) { this.changed.tabIndex = value; }
    getAttribute(name) {
        if (name in this.set) return this.set[name];
        const value = name === "class" ? this.props.className : name === "tabindex" ? this.changed.tabIndex ?? this.props.tabIndex : this.props[name];
        return value === undefined || value === null || value === false ? null : String(value);
    }
    setAttribute(name, value) { this.set[name] = String(value); }
    removeAttribute(name) { this.set[name] = null; }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    matches(selector) { return selects(this, selector); }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    contains(node) { return !!node && (node === this || this.contains(node.parent)); }
    querySelectorAll(selector) { return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getClientRects() { return [1]; }
    getBoundingClientRect() { return { bottom: 0 }; }
    scrollIntoView() { this.ownerDocument.scrolled.push(this.id); }
    addEventListener(type, run) { this.listeners.push({ type, run }); }
    removeEventListener(type, run) { this.listeners = this.listeners.filter(item => item.type !== type || item.run !== run); }
    emit(type, prop, event) {
        for (let node = this; node; node = node.parent) {
            node.props[prop]?.({ ...event, currentTarget: node });
            for (const { run } of [...node.listeners].filter(item => item.type === type)) run({ ...event, type });
        }
    }
    focus() {
        const document = this.ownerDocument, old = document.activeElement;
        if (this.props.disabled || !this.isConnected || old === this) return;
        document.activeElement = this;
        old.emit("focusout", "onBlurCapture", { target: old, relatedTarget: this });
        this.props.onFocus?.({ target: this });
        this.emit("focusin", "onFocusCapture", { target: this, relatedTarget: old });
    }
}

export function createDom() {
    const document = { hidden: false, scrolled: [], addEventListener() {}, removeEventListener() {} };
    const body = document.activeElement = document.body = new Node("body", document);
    document.querySelector = selector => body.querySelector(selector);
    document.querySelectorAll = selector => body.querySelectorAll(selector);
    document.getElementById = id => body.querySelector("#" + id);
    const frames = [];
    function place(parent, tree) {
        const seen = new Map();
        const flat = (item, path) => {
            if (Array.isArray(item)) return item.flatMap((child, index) => flat(child, path + "/" + (child?.key ?? index)));
            if (!item?.type) return [];
            const key = path + ":" + String(item.type) + ":" + (item.key ?? "");
            const node = parent.nodes.get(key) ?? new Node(item.type, document);
            const { ref } = node.props;
            Object.assign(node, { parent, props: item.props });
            seen.set(key, node);
            if (item.props.disabled && document.activeElement === node) document.activeElement = body;
            place(node, item.children);
            if (ref !== item.props.ref || typeof ref === "function") attach(ref, null);
            attach(item.props.ref, node);
            return [node];
        };
        const children = flat(tree, "");
        for (const [key, node] of parent.nodes) if (seen.get(key) !== node) drop(node);
        Object.assign(parent, { children, nodes: seen });
    }
    function attach(ref, node) {
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
    }
    function drop(node) {
        node.children.forEach(drop);
        attach(node.props.ref, null);
        if (document.activeElement === node) document.activeElement = body;
        node.parent = undefined;
    }
    return {
        document, body,
        commit: tree => place(body, tree),
        requestAnimationFrame: run => frames.push(run),
        frame: () => { for (const run of frames.splice(0)) run(); },
        get focused() { return document.activeElement; }
    };
}
