import test from "node:test";
import assert from "node:assert/strict";
import { selectCommunity } from "../src/discovery.ts";
import {
    MAX_DESCRIPTION, MAX_NAME, parseAddress, parseBranding, parseMetadata, showable, textProblem
} from "../plugin/protocol.ts";
import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };
import vectors from "../../../packages/protocol/community-text-vectors.json" with { type: "json" };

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

test("branding metadata is optional, and a bad part is left out", () => {
    const icon = "https://cdn.example/icon.png";
    assert.deepEqual(parseBranding({ branding: { version: 1, description: "  Classic games  ", icon, new: 1 } }),
        { version: 1, description: "Classic games" }, "a picture address is never passed on");
    assert.equal(parseBranding({ id: "community", name: "Retro Games" }), undefined);
    for (const branding of [null, [], "x", { version: 2, icon }, { icon }]) assert.equal(parseBranding({ branding }), undefined);
    for (const description of [null, 1, "", " ", "a\nb", "a\u202eb", "a\ud800", "x".repeat(161)]) {
        assert.deepEqual(parseBranding({ branding: { version: 1, description, icon } }), { version: 1 });
    }
});

test("the worker, the gateway and the client agree on names and descriptions", () => {
    for (const [field, max] of [["name", MAX_NAME], ["description", MAX_DESCRIPTION]]) {
        assert.equal(vectors[field].max, max);
        for (const list of ["accepted", "refused"]) {
            for (const { why, value, times = 1 } of [...vectors.any[list], ...vectors[field][list]]) {
                const text = value.repeat(times);
                assert.equal(textProblem(text, max) === undefined, list === "accepted", field + ": " + why);
                // Whatever may be saved can also be shown, and signs nobody out.
                if (list === "accepted") assert.ok(showable(text, max), field + ": " + why);
                if (list === "accepted" && field === "name") assert.equal(parseMetadata({ id: "id", name: text }, "id"), text);
            }
        }
    }
    assert.equal(textProblem("a\ud800", 100), "characters");
});

test("an older name that could not be saved today signs nobody out", () => {
    for (const name of [...vectors.stored.names, "\u{1f600}".repeat(100)]) {
        assert.notEqual(textProblem(name, MAX_NAME), undefined);
        assert.equal(parseMetadata({ id: "id", name }, "id"), name.trim());
    }
});

test("a name that shows nothing is refused", () => {
    for (const name of ["\u200b", "\u3164", "\ufeff", "\u2800", "\u{e0041}"]) {
        assert.throws(() => parseMetadata({ id: "id", name }, "id"), /Invalid community name/);
    }
});

test("only the exact voice chat capability counts as voice", async () => {
    const { parseVoiceChatCapability } = await import("../plugin/protocol.ts");
    const capability = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
    assert.deepEqual(parseVoiceChatCapability({ voiceChat: capability }), capability);
    assert.equal(parseVoiceChatCapability({}), undefined);
    for (const unknown of [
        null, {}, [], 1, { ...capability, version: 2 }, { ...capability, transport: "p2p" },
        { ...capability, encryption: "e2ee" }, { ...capability, audioOnly: false },
        { ...capability, extra: true }
    ]) {
        assert.equal(parseVoiceChatCapability({ voiceChat: unknown }), undefined);
    }
});

test("only the exact second capability beside the first counts as camera and screen", async () => {
    const { parseVoiceChatV2Capability } = await import("../plugin/protocol.ts");
    const voiceChat = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
    const voiceChatV2 = { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true };
    assert.deepEqual(parseVoiceChatV2Capability({ voiceChat, voiceChatV2 }), voiceChatV2);
    for (const doc of [{}, { voiceChat }, { voiceChatV2 }, { voiceChat: { ...voiceChat, version: 2 }, voiceChatV2 },
        ...[null, [], { ...voiceChatV2, version: 1 }, { ...voiceChatV2, camera: false }, { ...voiceChatV2, screen: 1 }, { ...voiceChatV2, encryption: "e2ee" }, { ...voiceChatV2, more: 1 }]
            .map(wrong => ({ voiceChat, voiceChatV2: wrong }))]) assert.equal(parseVoiceChatV2Capability(doc), undefined);
});

test("stages need their exact capability and the number of the community on Discord's routes", async () => {
    const { parseStageChannels } = await import("../plugin/protocol.ts");
    const stageChannels = { version: 1 }, memberDiscordApi = { version: 1, guildId: "81" };
    assert.deepEqual(parseStageChannels({ stageChannels, memberDiscordApi }), { version: 1, guildId: "81" });
    for (const doc of [{}, { stageChannels }, { memberDiscordApi }, { stageChannels: { version: 2 }, memberDiscordApi }, { stageChannels: { version: 1, more: 1 }, memberDiscordApi },
        { stageChannels: true, memberDiscordApi }, { stageChannels, memberDiscordApi: { version: 2, guildId: "81" } }, { stageChannels, memberDiscordApi: { version: 1, guildId: "081" } }])
        assert.equal(parseStageChannels(doc), undefined);
});
