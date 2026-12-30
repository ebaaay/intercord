import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

// Discord's own lookup, shortened, in the stable build 700817 and the Canary build 701719.
const builds = {
    stable: 'let I=s===eo.YvQ.SIDEBAR_CHAT,E=(0,hg.UN)("Channel"),C=null!=d;return E',
    canary: 'let I=s===eo.YvQ.SIDEBAR_CHAT||this.isAppChannelSearchInSidebar()&&s===eo.YvQ.SEARCH,E=(0,hg.UN)("Channel"),C=null!=d;return E'
};

for (const [name, source] of Object.entries(builds)) {
    test(`the local channel view skips the thread layout lookup in Discord's ${name} build`, () => {
        const { channelExperimentPatch: { match, replace } } = createRuntime().load("ChannelView.tsx", "channelExperimentPatch");
        const patched = source.replace(new RegExp(match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)")), replace);
        assert.notEqual(patched, source);
        const render = new Function("s", "d", "eo", "hg", patched);
        const asked = [];
        const run = intercord => render.call({ props: { intercord }, isAppChannelSearchInSidebar: () => false }, 0, null,
            { YvQ: { SIDEBAR_CHAT: 1, SEARCH: 2 } }, { UN: place => { asked.push(place); return "layout"; } });
        assert.equal(run(undefined), "layout");
        assert.equal(run({}), false);
        assert.deepEqual(asked, ["Channel"]);
    });
}
