import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { defaultDiscordId, encodeOffer, encodeProof, makeOffer, makeProof } from "./identityWireFixture.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ?
            specifier + ".ts" : specifier, context);
    }
});
const { parseOffer, parseProof } = await import("../plugin/identityWire.ts").finally(() => hooks.deregister());

const member = "m_" + Buffer.alloc(32, 1).toString("base64url");
const otherMember = "m_" + Buffer.alloc(32, 2).toString("base64url");
const destination = { origin: "https://intercord.test", id: "retro" };
const discordId = defaultDiscordId(member);
const otherDiscordId = defaultDiscordId(otherMember);
const jti = Buffer.alloc(32, 3).toString("base64url");
const issued = 1_800_000_000_000;
const expires = issued + 60_000;
const signature = Buffer.alloc(64, 0x5a);
const mac = Buffer.alloc(32, 0x5a);
const base64url = bytes => Buffer.from(bytes).toString("base64url");

function claims(version, overrides = {}, omit = []) {
    return Object.fromEntries([
        ["iss", "https://id.intercord.test"],
        ["aud", destination.origin],
        ["community_id", destination.id],
        ...version === 2 ? [["discord_id", discordId]] : [],
        ["sub", member],
        ["jti", jti],
        ["iat", issued],
        ["exp", expires],
        ["intent", "join"]
    ].filter(([key]) => !omit.includes(key))
        .map(([key, value]) => [key, Object.hasOwn(overrides, key) ? overrides[key] : value]));
}

function reorder(object, key, index) {
    const entries = Object.entries(object);
    const [entry] = entries.splice(entries.findIndex(([name]) => name === key), 1);
    entries.splice(index, 0, entry);
    return Object.fromEntries(entries);
}

function raw(prefix, payload, signatureBytes = signature) {
    const bytes = Buffer.isBuffer(payload) ? payload :
        Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
    return prefix + "." + base64url(bytes) + "." + base64url(signatureBytes);
}

function noncanonicalBase64url(value) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const index = alphabet.indexOf(value.at(-1));
    assert.ok(index >= 0);
    return value.slice(0, -1) + alphabet[index ^ 1];
}

test("client parses legacy and canonical proofs and offers", () => {
    const legacy = makeProof({ member, version: 1, jti, issued, expires });
    assert.deepEqual(parseProof(legacy.proof, member, destination), { version: 1 });
    const canonical = makeProof({ member, version: 2, discordId, jti, issued, expires });
    assert.deepEqual(parseProof(canonical.proof, member, destination), { version: 2, discordId });

    const legacyOffer = makeOffer({ member, version: 1, jti, issued, expires, revision: 4 });
    assert.equal(parseOffer(legacyOffer.offer, member, 4, 1), 1);
    const canonicalOffer = makeOffer({ member, version: 2, discordId, jti, issued, expires, revision: 4 });
    assert.equal(parseOffer(canonicalOffer.offer, member, 4, 2, discordId), 2);
});

test("client rejects malformed proof version prefixes and encodings", () => {
    const canonical = claims(2);
    const proof = encodeProof("icp2", canonical).proof;
    const [, payload, signed] = proof.split(".");
    for (const prefix of ["icp0", "icp3", "icp10", "icp1x", "ICP1", "icp", ""]) {
        assert.throws(() => parseProof(raw(prefix, canonical), member, destination), /Invalid proof version/);
    }
    assert.throws(() => parseProof(proof + "=", member, destination), /Invalid opaque value/);
    assert.throws(() => parseProof("icp2." + payload + "=." + signed, member, destination), /Invalid opaque value/);
    assert.throws(() => parseProof("icp2." + payload + "." + signed + "=", member, destination), /Invalid opaque value/);
    assert.throws(() => parseProof("icp2." + payload + "." + noncanonicalBase64url(signed), member, destination),
        /Invalid opaque value/);
    assert.throws(() => parseProof("icp2." + payload + "." + signed + ".extra", member, destination), /Invalid proof/);
    assert.throws(() => parseProof("icp2." + payload, member, destination), /Invalid proof/);
    assert.throws(() => parseProof(raw("icp2", Buffer.from([0xc3, 0x28])), member, destination), /Invalid UTF-8/);
    assert.throws(() => parseProof(raw("icp2", Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(canonical))
    ])), member, destination), /Invalid JSON/);
    assert.throws(() => parseProof(raw("icp2", JSON.stringify(canonical, null, 2)), member, destination),
        /Non-canonical JSON/);
    const duplicate = JSON.stringify(canonical).replace('"intent":"join"', '"intent":"resume","intent":"join"');
    assert.throws(() => parseProof(raw("icp2", duplicate), member, destination), /Non-canonical JSON/);
});

test("client requires exact ordered proof claims and rejects cross-version layouts", () => {
    const canonical = claims(2);
    const legacy = claims(1);
    assert.throws(() => parseProof(encodeProof("icp1", canonical).proof, member, destination), /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", legacy).proof, member, destination), /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", reorder(canonical, "discord_id", 8)).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", reorder(legacy, "sub", 2)).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", claims(2, {}, ["discord_id"])).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", { ...legacy, discord_id: undefined }).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", { ...legacy, discord_id: discordId }).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", { ...canonical, extra: true }).proof, member, destination),
        /Invalid proof claims/);
});

test("client validates proof issuer, target, ID, token and lifetime", () => {
    for (const bad of ["", "0", "01", "-1", "+1", " 1", "1 ", "1a", "100000000000000000000",
        "18446744073709551616", 8100000000000000, null, true, [], {}]) {
        assert.throws(() => parseProof(raw("icp2", claims(2, { discord_id: bad })), member, destination),
            /Invalid Discord ID/);
    }
    for (const issuer of ["", "http://id.intercord.test", "https://id.intercord.test/",
        "https://id.intercord.test/path", "https://user:pass@id.intercord.test", "https://id.intercord.test?x=1"]) {
        assert.throws(() => parseProof(raw("icp2", claims(2, { iss: issuer })), member, destination), /Invalid issuer/);
    }
    assert.throws(() => parseProof(raw("icp2", claims(2, { aud: "https://other.test" })), member, destination),
        /Invalid proof target/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { community_id: "other" })), member, destination),
        /Invalid proof target/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { sub: otherMember })), member, destination),
        /Invalid proof target/);
    assert.throws(() => parseProof(raw("icp2", claims(2)), otherMember, destination), /Invalid proof target/);
    assert.throws(() => parseProof(raw("icp2", claims(2)), "guest", destination), /Invalid proof target/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { jti: jti + "=" })), member, destination), /Invalid opaque value/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { exp: issued })), member, destination), /Invalid lifetime/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { exp: issued + 120_001 })), member, destination),
        /Invalid lifetime/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { iat: 0 })), member, destination), /Invalid lifetime/);
    assert.throws(() => parseProof(raw("icp2", claims(2, { intent: "resume" })), member, destination),
        /Invalid proof intent/);
});

test("client rejects offer downgrade, cross-version substitution and malformed envelopes", () => {
    const legacy = makeOffer({ member, version: 1, jti, issued, expires, revision: 4 });
    const canonical = makeOffer({ member, version: 2, discordId, jti, issued, expires, revision: 4 });

    assert.throws(() => parseOffer(legacy.offer, member, 4, 2, discordId), /Invalid offer version/);
    assert.throws(() => parseOffer(canonical.offer, member, 4, 1), /Invalid offer version/);
    assert.throws(() => parseOffer(canonical.offer, member, 4, 2), /Invalid offer identity/);
    assert.throws(() => parseOffer(canonical.offer, member, 4, 2, otherDiscordId), /Invalid offer identity/);
    assert.throws(() => parseOffer(legacy.offer, member, 4, 1, discordId), /Invalid offer fields/);

    const sixLegacy = encodeOffer("ica1", [member, discordId, jti, issued, expires, 4]);
    const fiveCanonical = encodeOffer("ica2", [member, jti, issued, expires, 4]);
    assert.throws(() => parseOffer(sixLegacy.offer, member, 4, 1), /Invalid offer fields/);
    assert.throws(() => parseOffer(fiveCanonical.offer, member, 4, 2, discordId), /Invalid offer fields/);
    for (const prefix of ["ica0", "ica3", "ica10", "ica1x", "ICA2", "ica", ""]) {
        assert.throws(() => parseOffer(raw(prefix, canonical.fields, mac), member, 4, 2, discordId),
            /Invalid offer version/);
    }
    for (const [version, offer, expectedDiscordId] of [[1, legacy, undefined], [2, canonical, discordId]]) {
        const [prefix, payload, signed] = offer.offer.split(".");
        for (const bad of [
            offer.offer + "=",
            prefix + "." + payload + "=." + signed,
            prefix + "." + payload + "." + signed + "=",
            prefix + "." + payload + "." + noncanonicalBase64url(signed),
            prefix + "." + payload + ".extra",
            prefix + "." + payload
        ]) {
            assert.throws(() => parseOffer(bad, member, 4, version, expectedDiscordId),
                /Invalid offer|Invalid opaque value/);
        }
    }
    assert.throws(() => parseOffer(raw("ica2", JSON.stringify(canonical.fields, null, 2), mac), member, 4, 2, discordId),
        /Non-canonical JSON/);
    assert.throws(() => parseOffer(raw("ica2", Buffer.from([0xc3, 0x28]), mac), member, 4, 2, discordId), /Invalid UTF-8/);
    assert.throws(() => parseOffer(raw("ica1", { member }, mac), member, 4, 1), /Invalid offer fields/);
});

test("client rejects tampered, reordered or invalid offer fields", () => {
    const valid = makeOffer({ member, version: 2, discordId, jti, issued, expires, revision: 4 });
    const fields = valid.fields;
    assert.throws(() => parseOffer(valid.offer, otherMember, 4, 2, discordId), /Invalid offer target/);
    assert.throws(() => parseOffer(valid.offer, "guest", 4, 2, discordId), /Invalid offer target/);
    assert.throws(() => parseOffer(valid.offer, member, 5, 2, discordId), /Invalid offer target/);
    assert.throws(() => parseOffer(valid.offer, member, -1, 2, discordId), /Invalid offer revision/);
    assert.throws(() => parseOffer(valid.offer, member, 4, 2, otherDiscordId), /Invalid offer identity/);
    assert.throws(() => parseOffer(raw("ica2", [jti, member, discordId, issued, expires, 4], mac),
        member, 4, 2, discordId), /Invalid offer target/);
    for (const bad of ["", "0", "01", "-1", "+1", "1a", "18446744073709551616", null, 1]) {
        assert.throws(() => parseOffer(raw("ica2", [member, bad, jti, issued, expires, 4], mac),
            member, 4, 2, discordId), /Invalid Discord ID/);
    }
    assert.throws(() => parseOffer(raw("ica2", [member, discordId, jti + "=", issued, expires, 4], mac),
        member, 4, 2, discordId), /Invalid opaque value/);
    assert.throws(() => parseOffer(raw("ica2", [member, discordId, jti, issued, issued, 4], mac),
        member, 4, 2, discordId), /Invalid lifetime/);
    assert.throws(() => parseOffer(raw("ica2", [fields[0], fields[1], fields[2], fields[3], fields[4] + 120_001, 4], mac),
        member, 4, 2, discordId), /Invalid lifetime/);
});
