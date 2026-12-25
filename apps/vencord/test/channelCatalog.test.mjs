import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { parseOwnerChannels, serializeChannels } = await import("../plugin/channelCatalog.ts");
hooks.deregister();

const catalog = {
    revision: 4,
    channels: [
        { id: "news", name: "News", type: "category", parentId: null, position: 0, topic: null, slowmode: 0, permissionsMode: "custom", overwrites: [{ id: "everyone" }] },
        { id: "general", name: "general", type: "text", parentId: "news", position: 1, topic: "Chat", slowmode: 5, permissionsMode: "category", overwrites: [] }
    ]
};

test("parses the owner catalog without exposing overwrite bodies", () => {
    const parsed = parseOwnerChannels(catalog);
    assert.equal(parsed.snapshot.revision, 4);
    assert.equal(parsed.snapshot.channels[1].topic, "Chat");
    assert.equal("overwrites" in parsed.snapshot.channels[0], false);
});

test("accepts voice metadata while keeping it audio-only", () => {
    const voice = { id: "voice", name: "Voice", type: "voice", parentId: "news", position: 2,
        topic: "Audio room", slowmode: 0, permissionsMode: "category", overwrites: [] };
    const parsed = parseOwnerChannels({ ...catalog, channels: [...catalog.channels, voice] });
    assert.equal(parsed.snapshot.channels[2].type, "voice");
    assert.throws(() => parseOwnerChannels({ ...catalog, channels: [...catalog.channels, { ...voice, slowmode: 1 }] }));
});

test("serializes edits while preserving permission metadata and dense ordering", () => {
    const parsed = parseOwnerChannels(catalog);
    const wire = serializeChannels(parsed.raw, parsed.snapshot.channels.map(channel => ({
        ...channel, name: channel.id === "general" ? "lobby" : channel.name
    })));
    assert.deepEqual(wire.map(channel => channel.position), [0, 1]);
    assert.equal(wire[1].permissionsMode, "category");
    assert.equal("overwrites" in wire[0], false);
});

test("rejects invalid parents and conversion of general", () => {
    const parsed = parseOwnerChannels(catalog);
    assert.throws(() => serializeChannels(parsed.raw, parsed.snapshot.channels.map(channel =>
        channel.id === "general" ? { ...channel, type: "announcement" } : channel)));
    assert.throws(() => serializeChannels(parsed.raw, parsed.snapshot.channels.map(channel =>
        channel.id === "general" ? { ...channel, parentId: "missing" } : channel)));
});

test("metadata edits cannot create, remove, or change channel kinds", () => {
    const raw = parseOwnerChannels(catalog).raw;
    const edits = raw.map(({ overwrites, ...channel }) => channel);
    assert.throws(() => serializeChannels(raw, edits.slice(1)), /edit set/);
    assert.throws(() => serializeChannels(raw, edits.map(channel => ({ ...channel, id: "new-channel" }))), /edit set/);
    assert.throws(() => serializeChannels(raw, edits.map(channel => channel.id === "general" ? { ...channel, type: "announcement" } : channel)), /edit/);
});

test("metadata edits preserve stored positions and authoritative text", () => {
    const unsorted = {
        revision: 4,
        channels: [
            { ...catalog.channels[1], name: " general ", topic: " Topic " },
            { ...catalog.channels[0], name: " News " }
        ]
    };
    const parsed = parseOwnerChannels(unsorted);
    assert.equal(parsed.snapshot.channels[0].name, " general ");
    const wire = serializeChannels(parsed.raw, parsed.snapshot.channels);
    assert.deepEqual(wire.map(channel => channel.position), [1, 0]);
    assert.equal(wire[0].name, " general ");
    assert.equal("overwrites" in wire[0], false);
});

test("metadata text rejects C1 controls and lone surrogates", () => {
    assert.throws(() => parseOwnerChannels({
        ...catalog,
        channels: catalog.channels.map(channel => channel.id === "general" ? { ...channel, name: "bad\u0080" } : channel)
    }));
    assert.throws(() => parseOwnerChannels({
        ...catalog,
        channels: catalog.channels.map(channel => channel.id === "general" ? { ...channel, topic: "bad\ud800" } : channel)
    }));
});

test("rejects sparse positions and invalid synchronized channel metadata", () => {
    assert.throws(() => parseOwnerChannels({
        ...catalog,
        channels: catalog.channels.map(channel => ({ ...channel, position: channel.id === "general" ? 2 : 0 }))
    }));
    assert.throws(() => parseOwnerChannels({
        ...catalog,
        channels: catalog.channels.map(channel => channel.id === "general"
            ? { ...channel, permissionsMode: "category", parentId: null, overwrites: [{ id: "x" }] }
            : channel)
    }));
    assert.throws(() => parseOwnerChannels({
        ...catalog,
        channels: catalog.channels.map(channel => channel.id === "news" ? { ...channel, topic: "invalid" } : channel)
    }));
});
