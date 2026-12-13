import assert from "node:assert/strict";
import test from "node:test";
import { handleInviteKey } from "../plugin/headerKeys.ts";

test("the header consumes held activation keys but opens one invite per press", () => {
    for (const key of ["Enter", " "]) {
        let opened = 0;
        const press = repeat => {
            const event = {
                key, repeat, prevented: false, stopped: false,
                preventDefault() { this.prevented = true; },
                stopPropagation() { this.stopped = true; }
            };
            handleInviteKey(event, () => true, () => opened++);
            assert.ok(event.prevented && event.stopped);
            return opened;
        };
        assert.deepEqual([false, true, true, false].map(press), [1, 1, 1, 2]);
    }
});

test("the invite handler leaves navigation and menu keys alone", () => {
    for (const key of ["Tab", "Escape", "ArrowDown", "F10"]) {
        handleInviteKey({ key, repeat: false, preventDefault: assert.fail, stopPropagation: assert.fail }, assert.fail, assert.fail);
    }
});

test("Enter and Space remain available to other header controls", () => {
    for (const key of ["Enter", " "]) {
        for (const repeat of [false, true]) {
            handleInviteKey({ key, repeat, preventDefault: assert.fail, stopPropagation: assert.fail }, () => false, assert.fail);
        }
    }
});
