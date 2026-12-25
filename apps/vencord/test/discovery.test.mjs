import test from "node:test";
import assert from "node:assert/strict";
import { selectCommunity } from "../src/discovery.ts";
import { parseAddress, parseBranding, parseMetadata } from "../plugin/protocol.ts";
import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

test("selects the advertised default or an explicit community", () => {
    assert.deepEqual(selectCommunity(example), {
        origin: example.origin, communityId: example.communities.retro
    });
    const communities = { ...example.communities, other: "other_id-2" };
    assert.equal(selectCommunity({ ...example, communities }, "other").communityId, "other_id-2");
});

test("rejects unlisted names and unknown versions", () => {
    for (const name of ["missing", "constructor", "__proto__"]) {
        assert.throws(() => selectCommunity(example, name));
    }
    assert.throws(() => selectCommunity({ ...example, version: 2 }));
});

test("rejects noncanonical service origins", () => {
    for (const origin of ["http://example.com", "https://example.com/path",
        "https://user@example.com", "https://example.com:8443", "https://example.com:443",
        "https://127.1", "https://[::1]", "https://EXAMPLE.com", "https://example.com/",
        "https://example.com#x", "https://example.com?x", "https://localhost"]) {
        assert.throws(() => selectCommunity({ ...example, origin }));
    }
});

test("normalizes DNS names and rejects URLs, invite secrets and IP literals", () => {
    assert.deepEqual(parseAddress("Games.Example"), { domain: "games.example", slug: undefined });
    assert.deepEqual(parseAddress("bücher.example/retro-2"), { domain: "xn--bcher-kva.example", slug: "retro-2" });
    for (const address of ["", "example", "a..b", "https://games.example", "a.b/hi/there",
        "a.b/x?invite=123", "a.b/#secret", "user@a.b", "a.b:443", "a.b\\path", "a.b/",
        "a.b/UPPER", "a.b/" + "x".repeat(65), "x".repeat(64) + ".example",
        "%61.b", "a.b.", " a.b", "a.\nb", "127.1", "2130706433", "0x7f.0.0.1", "[::1]"]) {
        assert.throws(() => parseAddress(address), address);
    }
});

test("validates the default and all advertised entries even for explicit lookups", () => {
    for (const doc of [null, [], {}, { ...example, default: "missing" }, { ...example, communities: [] },
        { ...example, communities: null }, { ...example, communities: { ...example.communities, "": "id" } }]) {
        assert.throws(() => selectCommunity(doc, "retro"));
    }
    for (const id of [null, 1, {}, "", "../id", ".", "id?x", "a".repeat(129)]) {
        assert.throws(() => selectCommunity({ ...example, communities: { ...example.communities, other: id } }));
    }
});

test("metadata must identify the selected community and provide a displayable name", () => {
    const id = example.communities.retro;
    assert.equal(parseMetadata({ id, name: " Retro Games " }, id), "Retro Games");
    assert.throws(() => parseMetadata({ id: "other", name: "Retro Games" }, id));
    for (const name of [undefined, null, 123, "  ", "a\nb", "test\u202E", "x".repeat(101)]) {
        assert.throws(() => parseMetadata({ id, name }, id));
    }
});

test("community name limits count whole code points and reject unpaired surrogates", () => {
    const id = example.communities.retro;
    const gamepad = "\u{1F3AE}";
    const name = gamepad.repeat(100);
    assert.equal(parseMetadata({ id, name: " " + name + " " }, id), name);
    assert.throws(() => parseMetadata({ id, name: name + gamepad }, id), /Invalid community name/);
    for (const half of ["\uD83C", "\uDFAE"]) {
        assert.throws(() => parseMetadata({ id, name: "Retro " + half }, id), /Invalid community metadata/);
    }
});

test("branding metadata is optional and strict", () => {
    assert.deepEqual(parseBranding({ branding: { version: 1, description: "  Classic games  ", icon: "https://cdn.example/icon.png" } }), { version: 1, description: "Classic games", icon: "https://cdn.example/icon.png" });
    assert.equal(parseBranding({ id: "community", name: "Retro Games" }), undefined);
    assert.throws(() => parseBranding({ branding: { version: 1, icon: "http://cdn.example/icon.png" } }));
});

test("voice chat capability is optional and strict", async () => {
    const { parseVoiceChatCapability } = await import("../plugin/protocol.ts");
    const capability = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
    assert.deepEqual(parseVoiceChatCapability({ voiceChat: capability }), capability);
    assert.equal(parseVoiceChatCapability({}), undefined);
    for (const invalid of [
        null, {}, { ...capability, version: 2 }, { ...capability, transport: "p2p" },
        { ...capability, encryption: "e2ee" }, { ...capability, audioOnly: false },
        { ...capability, extra: true }
    ]) {
        assert.throws(() => parseVoiceChatCapability({ voiceChat: invalid }), /Unsupported voice chat capability/);
    }
});
