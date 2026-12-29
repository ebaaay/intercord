import assert from "node:assert/strict";
import { workspaceEscape } from "../plugin/messageKeys.ts";

// Models the order of a real key press: capture on window, capture on document,
// the focused control, document, then Discord's own shortcut on window, which cancels every
// Escape that reaches it.
export function workspace() {
    const events = [];
    const state = { busy: false, role: "" };
    const listeners = [], held = [];
    const target = registry => ({
        addEventListener: (type, fn, capture = false) => registry.push({ type, fn, capture }),
        removeEventListener: (type, fn, capture = false) => {
            const index = registry.findIndex(l => l.type === type && l.fn === fn && l.capture === capture);
            if (index >= 0) registry.splice(index, 1);
        }
    });
    const body = {};
    const document = {
        ...target(listeners), body, defaultView: target(held),
        querySelector: selector => selector.includes(`[role="${state.role}"]`) || !!state.modal && selector.includes("[aria-modal")
    };
    const field = {}, channel = {};
    const sidebar = { contains: node => node === sidebar || node === channel };
    const page = {
        contains: node => node === page || node === field,
        querySelector: selector => state.busy && selector === '.ic-composer[aria-busy="true"]',
        ownerDocument: document
    };
    const pin = { contains: node => node === pin, focus: () => events.push("focus") };
    const rail = {
        querySelector: selector => selector === '.ic-rail-icon[aria-selected="true"]' ? pin : null
    };
    const stop = workspaceEscape(page, sidebar, rail, () => events.push("close"));
    function emit(type, capture, event, registry = listeners) {
        for (const l of [...registry]) if (l.type === type && l.capture === capture) l.fn(event);
    }
    function escape(init, path = [field, page], focus = path[0], control = () => {}) {
        document.activeElement = focus;
        const event = {
            defaultPrevented: false, ...init, target: path[0], composedPath: () => path,
            preventDefault() { event.defaultPrevented = true; },
            stopPropagation() { event.stopped = true; }
        };
        for (const step of [
            () => emit("keydown", true, event, held), () => emit("keydown", true, event),
            () => control(event), () => emit("keydown", false, event)
        ]) if (!event.stopped) step();
        const discord = !event.stopped && !event.defaultPrevented;
        if (event.stopped) assert.ok(event.defaultPrevented);
        return discord;
    }
    function touch(path, type = "pointerdown") {
        emit(type, true, { target: path[0], composedPath: () => path });
    }
    const release = (type, key) => emit(type, type === "keyup", { key }, held);
    return { state, events, listeners, held, escape, touch, release, stop, body, field, page, channel, sidebar, pin, rail };
}
