import test from "node:test";
import assert from "node:assert/strict";
import { selectCommunity } from "../src/discovery.ts";
import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

test("selects the advertised default or an explicit community", () => {
    assert.deepEqual(selectCommunity(example), {
        origin: example.origin, communityId: example.communities.retro
    });
    assert.equal(selectCommunity(example, "retro").communityId, example.communities.retro);
});

test("rejects unlisted names and unknown versions", () => {
    for (const name of ["missing", "constructor", "__proto__"]) {
        assert.throws(() => selectCommunity(example, name));
    }
    assert.throws(() => selectCommunity({ ...example, version: 2 }));
});

test("rejects noncanonical service origins", () => {
    for (const origin of ["http://example.com", "https://example.com/path",
        "https://user@example.com", "https://example.com:8443"]) {
        assert.throws(() => selectCommunity({ ...example, origin }));
    }
});
