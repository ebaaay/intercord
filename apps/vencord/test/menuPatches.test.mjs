import assert from "node:assert/strict";
import test from "node:test";

import { createLoader } from "./pluginLoader.mjs";

const load = createLoader({
    host: { findByCodeLazy() {}, extractAndLoadChunks() {}, React: {} },
    globals: { console }
});
const { messageMenuPatches } = load("MessageMenu.tsx");
const { channelMenuPatch } = load("ChannelMenu.tsx");

// Hand-written modules with the shape of Discord's minified menus.
const icon = 'leadingAccessory:{type:"icon",icon:a.Trash},icon:a.Trash';
const messageDelete = `(e,t,n){n.d(t,{A:(m,c)=>(0,r.jsx)(o.D,{id:"delete",label:i.intl.string(i.t.abc),action:function(e){e.shiftKey?b.A.now(c.id):p.A.confirmDelete(c,m,!0)},color:"danger",${icon}})})}`;
// The item has no icon of its own. The next item's icon is close enough to be captured by mistake.
const projectDelete = '(e,t,n){n.d(t,{A:()=>[(0,r.jsx)(o.D,{id:"delete",label:i.intl.string(i.t.xyz),color:"danger",action:M}),' +
    '(0,r.jsx)(o.D,{id:"copy-id",label:"ID",leadingAccessory:{type:"icon",icon:a.Id},icon:a.Id})]})}';
const groupDelete = '(e,t,n){n.d(t,{A:()=>(0,r.jsx)(o.D,{id:"delete",label:i.intl.string(i.t.xyz),action:M})})}';

function channelMenu(location, navId, flag = '"data-menu-migrated":!0,') {
    const groups = ["mark-as-read-or-favorite", "channel-actions", "notifications", "developer-actions"]
        .map(key => `(0,r.jsx)(s.G,{children:x},"${key}")`).join(",");
    return `(e,t,n){function M(c){let x=(0,q.A)(c,"${location}");return(0,r.jsxs)(o.W,{${flag}navId:"${navId}",onClose:a.Z,"aria-label":i.intl.string(i.t.abc),onSelect:d,children:[${groups}]})}n.d(t,{A:M})}`;
}
const textMenu = channelMenu("ChannelListTextChannelContextMenu", "channel-context");
const voiceMenu = channelMenu("ChannelListVoiceChannelContextMenu", "channel-context");
const threadMenu = channelMenu("Thread", "thread-context", "");
const overlayMenu = channelMenu("Overlay", "overlay-channel-context", "");

// Vencord tries a patch on each module when it first runs and drops it after the first match.
function patched(patch, modules) {
    const index = modules.findIndex(source => typeof patch.find === "string" ? source.includes(patch.find) : patch.find.test(source));
    if (index < 0) return;
    const { match, replace } = patch.replacement;
    const pattern = new RegExp(match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)"), match.flags);
    return { source: modules[index], result: modules[index].replace(pattern, replace) };
}

function onlyInserts(before, after) {
    let start = 0;
    while (start < before.length && before[start] === after[start]) start++;
    return after.length > before.length && after.endsWith(before.slice(start));
}

for (const [name, patch, wanted, others, binding] of [
    ["delete item", messageMenuPatches[1], messageDelete, [projectDelete, groupDelete], '$self.bindMessageMenu("delete"'],
    ["channel menu", channelMenuPatch, textMenu, [voiceMenu, threadMenu, overlayMenu], "$self.bindChannelMenu("]
]) {
    test(`the ${name} patch ignores similar Discord menus in any load order`, () => {
        for (const other of others) {
            assert.equal(patched(patch, [other]), undefined, "A similar menu must not use up the patch");
            for (const order of [[other, wanted], [wanted, other]]) {
                const { source, result } = patched(patch, order);
                assert.equal(source, wanted);
                assert.ok(result.includes(binding), "The patch must bind the menu");
                assert.ok(onlyInserts(wanted, result), "Discord's own code must stay as it was");
            }
        }
    });
}
