import assert from "node:assert/strict";
import test from "node:test";
import { captureReplyBar } from "../plugin/replyBar.ts";

// Structural fixture only. The original event handlers must never be invoked.
const fixture = [
    'function module(){function bar(){let suggest=settings.showThreadPromptOnReply&&allowed;',
    'return(0,j.jsx)("div",{className:c.clip,children:(0,j.jsxs)("div",{className:c.box,children:[',
    '(0,j.jsxs)("div",{className:c.bar,children:[(0,j.jsx)(h.A,{id:description,children:l.intl.formatToPlainString(l.t.EpJL4E,{username:user})}),',
    '(0,j.jsx)(b.D,{onClick:routeDiscord,focusProps:{offset:{top:-8,right:-4,bottom:-8,left:-4}},',
    'children:(0,j.jsx)(t.E,{color:"text-default",className:s()(c.text,c.label),variant:"body-sm/normal",',
    'children:l.intl.format(l.t["8E4GxS"],{userHook:()=>(0,j.jsx)(f.g,{className:c.name,name:user,colorString:hue,colorStrings:gradient,roleName:role})})})}),',
    '(0,j.jsxs)("div",{className:c.actions,children:[mention&&(0,j.jsxs)(j.Fragment,{children:toggleDiscord}),',
    '(0,j.jsx)(cancel,{onClick:function(e){cancelDiscord(e)},"aria-label":l.intl.string(l.t.jSnJGT)})]})]})]})})}}'
].join("");

test("reply bar keeps native presentation with only local navigation and cancel actions", () => {
    const patched = captureReplyBar(fixture);
    const binding = patched.slice(fixture.length - 1);
    assert.ok(patched.startsWith(fixture.slice(0, -1)));
    assert.match(binding, /bindReplyBar/);
    assert.match(binding, /onClick:ic\.jump/);
    assert.match(binding, /onClick:ic\.cancel/);
    assert.match(binding, /children:\[ic\.toggle,/);
    assert.match(binding, /name:ic\.name,colorString:ic\.color,roleName:ic\.roleName/);
    assert.doesNotMatch(binding, /Discord|showThreadPromptOnReply|mention/);
    // Parse the generated binding without executing it.
    assert.doesNotThrow(() => new Function(binding.slice(0, -1)));
});

test("unrecognized reply bar fragments leave the factory untouched", () => {
    for (const marker of ["showThreadPromptOnReply", "EpJL4E", "8E4GxS", "roleName", "Fragment", "jSnJGT"]) {
        const changed = fixture.replace(marker, "unsupported");
        assert.equal(captureReplyBar(changed), changed);
    }
});
