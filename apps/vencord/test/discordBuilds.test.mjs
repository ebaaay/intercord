import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

// Places where Discord's stable build 700817 and its Canary build 701719 differ, shortened
// to what a patch looks at. A patch that misses one of them takes its whole group along.
const expression = match => new RegExp(match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)"));
function apply({ match, replace }, source) {
    const patched = source.replace(expression(match), replace);
    assert.notEqual(patched, source, "The patch must fit");
    return patched;
}

for (const [build, more] of Object.entries({ stable: "", canary: "||this.isAppChannelSearchInSidebar()&&s===eo.YvQ.SEARCH" })) {
    test(`${build}: the local channel view skips Discord's thread layout lookup`, () => {
        const { channelExperimentPatch } = createRuntime().load("ChannelView.tsx", "channelExperimentPatch");
        const source = `let I=s===eo.YvQ.SIDEBAR_CHAT${more},E=(0,hg.UN)("Channel"),C=null!=d;return E`;
        const render = new Function("s", "d", "eo", "hg", apply(channelExperimentPatch, source));
        const asked = [];
        const run = intercord => render.call({ props: { intercord }, isAppChannelSearchInSidebar: () => false }, 0, null,
            { YvQ: { SIDEBAR_CHAT: 1, SEARCH: 2 } }, { UN: place => { asked.push(place); return "layout"; } });
        assert.equal(run(undefined), "layout");
        assert.equal(run({}), false);
        assert.deepEqual(asked, ["Channel"]);
    });
}

const row = createRuntime().load("nativeMessage.ts", "nativeMessagePatches").nativeMessagePatches[0].replacement;
const part = marker => row.find(({ match }) => match.source.includes(marker));

// The last statement of a module has no semicolon.
for (const [build, end] of Object.entries({ stable: ";let nI=1}", canary: "}" })) {
    test(`${build}: the message row is captured after its definition`, () => {
        const source = "{let nH=i.memo(function(e){let n;o()(1,\"Message must not be a thread starter message\");" +
            "return null!=n?(0,l.jsx)(G.A,{children:n},`bg-flash-${s}`):n})" + end;
        const bound = [];
        const patched = apply(part("bg-flash-"), source).replace("$self", "self");
        new Function("i", "o", "l", "G", "self", patched)({ memo: component => ({ component }) }, () => () => {}, {}, {},
            { bindNativeMessage: component => bound.push(component) });
        assert.equal(bound.length, 1);
        assert.equal(typeof bound[0].component, "function");
    });
}

// Canary can leave out the header and the attachments of a message.
for (const [build, header, extra] of [["stable", "V", ""], ["canary", "V||eR", "eR?void 0:"]]) {
    test(`${build}: a local row keeps its header and gets no Discord attachments`, () => {
        const source = `({childrenHeader:${header}?void 0:nf({messageProps:e,setPopout:el,messagePopouts:en,replyReference:W,author:eO,repliedMessage:ee,roleIcon:eF}),` +
            `childrenAccessories:${extra}(0,em.A)({channelMessageProps:e,hasSpoilerEmbeds:eD,hideActivityInvite:z}),childrenButtons:0})`;
        const patched = apply(part("childrenAccessories:"), apply(part("childrenHeader:"), source));
        const run = (icLocal, V, eR) => new Function("icLocal", "V", "eR", "nf", "em", "e", "el", "en", "W", "eO", "ee", "eF", "eD", "z", "return " + patched)(
            icLocal, V, eR, ({ author }) => author, { A: () => "attachments" }, 0, 0, 0, 0, "Discord's author");
        const local = run({ author: "local author" }, false, false);
        assert.deepEqual([local.childrenHeader, local.childrenAccessories], ["local author", null]);
        const native = run(undefined, false, false);
        assert.deepEqual([native.childrenHeader, native.childrenAccessories], ["Discord's author", "attachments"]);
        if (extra) assert.deepEqual([run(undefined, false, true).childrenHeader, run(undefined, false, true).childrenAccessories], [undefined, undefined]);
    });
}

// Stable wraps the category at once. Canary names it first.
const category = "function(e){let t,{channel:i,connectChannelDragSource:l,connectChannelDropTarget:s,disableManageChannels:o,position:d,sortingPosition:u,hideIcon:g}=e;return i})";
for (const [build, source] of Object.entries({ stable: `return x(a.memo(${category})`, canary: `let tM=a.memo(${category},tO=x(tM);return tO` })) {
    test(`${build}: Discord's category is captured before its drag and drop`, () => {
        const text = readFileSync(new URL("../plugin/index.tsx", import.meta.url), "utf8");
        const match = new RegExp(/match: \/(\(\\i\\\.memo\)\(\?=.*connectChannelDragSource.*)\/,/.exec(text)[1]);
        const { captureCategory, Category } = createRuntime().load("Category.tsx", "captureCategory, Category", { useMemo: make => make(), findByCodeLazy: () => record => record });
        const patched = apply({ match, replace: "self.captureCategory($1)" }, source);
        const wrapped = new Function("x", "a", "self", patched)(component => ({ dragging: component }),
            { memo: component => ({ memo: component }) }, { captureCategory });
        assert.equal(typeof wrapped.dragging.memo, "function");
        const shown = Category({ id: "1", guildId: "2", name: "Rooms", section: 0 });
        assert.equal(shown.type, wrapped.dragging);
    });
}
