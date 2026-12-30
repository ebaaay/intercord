import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { defaultDiscordId, encodeOffer, encodeProof, formatSpec, makeOffer, makeProof, makeStatement, wireFormats } from "./identityWireFixture.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ?
            specifier + ".ts" : specifier, context);
    }
});
const { parseOffer, parseProof, parseStatement } = await import("../plugin/identityWire.ts").finally(() => hooks.deregister());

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

const layouts = {
    "icp1-unbound": ["iss", "aud", "community_id", "sub", "jti", "iat", "exp", "intent"],
    "icp1-bound": ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"],
    "icp2": ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]
};

const claimValues = {
    iss: "https://id.intercord.test", aud: destination.origin, community_id: destination.id,
    discord_id: discordId, sub: member, jti, iat: issued, exp: expires, intent: "join"
};

function claims(format, overrides = {}, omit = []) {
    return Object.fromEntries(layouts[format]
        .filter(key => !omit.includes(key))
        .map(key => [key, Object.hasOwn(overrides, key) ? overrides[key] : claimValues[key]]));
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

const proofPrefix = format => formatSpec(format).proofPrefix;
const expectedId = format => format === "icp1-unbound" ? undefined : discordId;

test("client parses pre-#165, PR-165-era and canonical proofs and matching offers", () => {
    for (const format of wireFormats) {
        const proof = makeProof({ member, format, discordId, jti, issued, expires });
        assert.deepEqual(parseProof(proof.proof, member, destination),
            expectedId(format) === undefined ? { format } : { format, discordId });

        const offer = makeOffer({ member, format, discordId, jti, issued, expires, revision: 4 });
        assert.equal(parseOffer(offer.offer, member, 4, format, expectedId(format)), format);
    }
});

test("client rejects malformed proof version prefixes and encodings", () => {
    const canonical = claims("icp2");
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
    assert.throws(() => parseProof("icp2." + noncanonicalBase64url(payload) + "." + signed, member, destination),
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

test("client dual-reads both icp1 layouts and requires exact ordered claims", () => {
    const unbound = claims("icp1-unbound");
    const bound = claims("icp1-bound");
    const canonical = claims("icp2");

    assert.deepEqual(parseProof(encodeProof("icp1", unbound).proof, member, destination), { format: "icp1-unbound" });
    assert.deepEqual(parseProof(encodeProof("icp1", bound).proof, member, destination),
        { format: "icp1-bound", discordId });
    assert.deepEqual(parseProof(encodeProof("icp2", canonical).proof, member, destination),
        { format: "icp2", discordId });

    assert.throws(() => parseProof(encodeProof("icp2", unbound).proof, member, destination), /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", claims("icp2", {}, ["discord_id"])).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp2", { ...canonical, extra: true }).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", reorder(bound, "discord_id", 8)).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", reorder(unbound, "sub", 2)).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", { ...unbound, discord_id: discordId }).proof, member, destination),
        /Invalid proof claims/);
    assert.throws(() => parseProof(encodeProof("icp1", { ...bound, extra: true }).proof, member, destination),
        /Invalid proof claims/);

    for (const [format, value] of [["icp1-unbound", unbound], ["icp1-bound", bound], ["icp2", canonical]]) {
        const prefix = proofPrefix(format);
        assert.throws(() => parseProof(raw(prefix, JSON.stringify(value, null, 2)), member, destination),
            /Non-canonical JSON/);
        const duplicate = JSON.stringify(value).replace('"intent":"join"', '"intent":"resume","intent":"join"');
        assert.throws(() => parseProof(raw(prefix, duplicate), member, destination), /Non-canonical JSON/);
        assert.throws(() => parseProof(raw(prefix, Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(value))
        ])), member, destination), /Invalid JSON/);
    }
});

test("client rejects malformed or null canonical IDs in both bound proof formats", () => {
    for (const format of ["icp1-bound", "icp2"]) {
        for (const bad of ["", "0", "01", "-1", "+1", " 1", "1 ", "1a", "100000000000000000000",
            "18446744073709551616", 8100000000000000, null, true, [], {}]) {
            assert.throws(() => parseProof(raw(proofPrefix(format), claims(format, { discord_id: bad })),
                member, destination), /Invalid Discord ID/);
        }
    }
});

test("client validates proof issuer, target, token and lifetime in every format", () => {
    for (const format of wireFormats) {
        const prefix = proofPrefix(format);
        assert.throws(() => parseProof(raw(prefix, claims(format, { aud: "https://other.test" })),
            member, destination), /Invalid proof target/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { community_id: "other" })),
            member, destination), /Invalid proof target/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { sub: otherMember })),
            member, destination), /Invalid proof target/);
        assert.throws(() => parseProof(raw(prefix, claims(format)), otherMember, destination),
            /Invalid proof target/);
        assert.throws(() => parseProof(raw(prefix, claims(format)), "guest", destination),
            /Invalid proof target/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { jti: jti + "=" })),
            member, destination), /Invalid opaque value/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { exp: issued })),
            member, destination), /Invalid lifetime/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { exp: issued + 120_001 })),
            member, destination), /Invalid lifetime/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { iat: 0 })),
            member, destination), /Invalid lifetime/);
        assert.throws(() => parseProof(raw(prefix, claims(format, { intent: "resume" })),
            member, destination), /Invalid proof intent/);
    }

    for (const bad of ["", "http://id.intercord.test", "https://id.intercord.test/",
        "https://id.intercord.test/path", "https://user:pass@id.intercord.test", "https://id.intercord.test?x=1"]) {
        assert.throws(() => parseProof(raw("icp2", claims("icp2", { iss: bad })), member, destination), /Invalid issuer/);
    }
});

test("client accepts only the offer layout selected by the proof format", () => {
    const offers = Object.fromEntries(wireFormats.map(format => [format,
        makeOffer({ member, format, discordId, jti, issued, expires, revision: 4 })]));

    for (const expected of wireFormats) {
        for (const actual of wireFormats) {
            if (expected === actual) {
                assert.equal(parseOffer(offers[actual].offer, member, 4, expected, expectedId(expected)), expected);
            } else {
                assert.throws(() => parseOffer(offers[actual].offer, member, 4, expected, expectedId(expected)),
                    /Invalid offer version/);
            }
        }
    }

    assert.throws(() => parseOffer(offers["icp1-unbound"].offer, member, 4, "icp1-unbound", discordId),
        /Invalid offer fields/);
    assert.throws(() => parseOffer(offers["icp1-bound"].offer, member, 4, "icp1-bound"),
        /Invalid offer identity/);
    assert.throws(() => parseOffer(offers["icp1-bound"].offer, member, 4, "icp1-bound", otherDiscordId),
        /Invalid offer identity/);
    assert.throws(() => parseOffer(offers["icp2"].offer, member, 4, "icp2"),
        /Invalid offer identity/);
    assert.throws(() => parseOffer(offers["icp2"].offer, member, 4, "icp2", otherDiscordId),
        /Invalid offer identity/);
    assert.throws(() => parseOffer(offers["icp2"].offer, member, 4, "icp2", "01"),
        /Invalid Discord ID/);

    const fiveUnderIca2 = encodeOffer("ica2", [member, jti, issued, expires, 4]);
    assert.throws(() => parseOffer(fiveUnderIca2.offer, member, 4, "icp2", discordId), /Invalid offer fields/);
    for (const prefix of ["ica0", "ica3", "ica10", "ica1x", "ICA2", "ica", ""]) {
        assert.throws(() => parseOffer(raw(prefix, offers.icp2.fields, mac), member, 4, "icp2", discordId),
            /Invalid offer version/);
    }
});

test("client rejects malformed offer encodings in every format", () => {
    for (const format of wireFormats) {
        const offer = makeOffer({ member, format, discordId, jti, issued, expires, revision: 4 });
        const [prefix, payload, signed] = offer.offer.split(".");
        for (const bad of [
            offer.offer + "=",
            prefix + "." + payload + "=." + signed,
            prefix + "." + payload + "." + signed + "=",
            prefix + "." + payload + "." + noncanonicalBase64url(signed),
            prefix + "." + noncanonicalBase64url(payload) + "." + signed,
            prefix + "." + payload + ".extra",
            prefix + "." + payload
        ]) {
            assert.throws(() => parseOffer(bad, member, 4, format, expectedId(format)), /Invalid/);
        }
        assert.throws(() => parseOffer(raw(prefix, JSON.stringify(offer.fields, null, 2), mac),
            member, 4, format, expectedId(format)), /Non-canonical JSON/);
        assert.throws(() => parseOffer(raw(prefix, Buffer.from([0xc3, 0x28]), mac),
            member, 4, format, expectedId(format)), /Invalid UTF-8/);
        assert.throws(() => parseOffer(raw(prefix, Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(offer.fields))
        ]), mac), member, 4, format, expectedId(format)), /Invalid JSON/);
        assert.throws(() => parseOffer(raw(prefix, { member }, mac),
            member, 4, format, expectedId(format)), /Invalid offer fields/);
    }
});

test("client rejects tampered, reordered or invalid offer fields in every format", () => {
    const badIds = ["", "0", "01", "-1", "+1", "1a", "18446744073709551616", null, 1];

    for (const format of wireFormats) {
        const valid = makeOffer({ member, format, discordId, jti, issued, expires, revision: 4 });
        const identity = expectedId(format);
        assert.throws(() => parseOffer(valid.offer, otherMember, 4, format, identity), /Invalid offer target/);
        assert.throws(() => parseOffer(valid.offer, "guest", 4, format, identity), /Invalid offer target/);
        assert.throws(() => parseOffer(valid.offer, member, 5, format, identity), /Invalid offer target/);
        assert.throws(() => parseOffer(valid.offer, member, -1, format, identity), /Invalid offer revision/);
        assert.throws(() => parseOffer(raw(formatSpec(format).offerPrefix,
            [jti, ...valid.fields.slice(1)], mac), member, 4, format, identity), /Invalid offer target/);

        if (format === "icp1-unbound") {
            const fields = valid.fields;
            assert.throws(() => parseOffer(raw("ica1", [fields[0], fields[1], fields[2], fields[3] + 120_001, fields[4]], mac),
                member, 4, format, identity), /Invalid lifetime/);
            assert.throws(() => parseOffer(raw("ica1", [fields[0], fields[1], fields[2], fields[2], fields[4]], mac),
                member, 4, format, identity), /Invalid lifetime/);
        } else {
            for (const bad of badIds) {
                assert.throws(() => parseOffer(raw(formatSpec(format).offerPrefix,
                    [member, bad, jti, issued, expires, 4], mac), member, 4, format, identity),
                /Invalid Discord ID/);
            }
            assert.throws(() => parseOffer(raw(formatSpec(format).offerPrefix,
                [member, discordId, jti + "=", issued, expires, 4], mac), member, 4, format, identity),
            /Invalid opaque value/);
            assert.throws(() => parseOffer(raw(formatSpec(format).offerPrefix,
                [member, discordId, jti, issued, issued, 4], mac), member, 4, format, identity),
            /Invalid lifetime/);
            assert.throws(() => parseOffer(raw(formatSpec(format).offerPrefix,
                [member, discordId, jti, issued, expires + 120_001, 4], mac), member, 4, format, identity),
            /Invalid lifetime/);
        }
    }
});

test("a profile statement counts only beside its own proof", () => {
    const proof = makeProof({ member });
    const statement = makeStatement(proof.claims);
    const all = { username: "ann.smith", global_name: "Ann", avatar: "0123456789abcdef0123456789abcdef" };
    assert.deepEqual(parseStatement(statement, proof.proof), all);
    assert.deepEqual(parseStatement(makeStatement(proof.claims, { global_name: null, avatar: null }), proof.proof),
        { username: "ann.smith" });
    // One value that does not fit, and none of it is passed on.
    for (const unfit of [
        { global_name: "\u2800\u200b " }, { global_name: "x".repeat(33) }, { global_name: "Ann\u202e" }, { global_name: 5 },
        { username: "Ann Smith" }, { avatar: "https://elsewhere.unregisteredzone/a.png" }, { avatar: "../" + all.avatar.slice(3) }
    ]) assert.equal(parseStatement(makeStatement(proof.claims, unfit), proof.proof), undefined, JSON.stringify(unfit));
    assert.equal(parseStatement(makeStatement(proof.claims, { global_name: "x".repeat(32) }), proof.proof).global_name.length, 32);
    for (const claim of ["iss", "aud", "community_id", "discord_id", "sub", "jti"]) {
        assert.equal(parseStatement(makeStatement({ ...proof.claims, [claim]: "other" }), proof.proof), undefined, claim);
    }
    const [, payload, signature] = statement.split(".");
    const reordered = Object.fromEntries(Object.entries(JSON.parse(Buffer.from(payload, "base64url"))).reverse());
    for (const bad of [
        "icp2." + payload + "." + signature, "ipr1." + payload, statement + ".x", "ipr1." + payload + "." + signature.slice(2),
        encodeProof("ipr1", reordered).proof, makeStatement(proof.claims, { email: "ann@example.test" }),
        proof.proof, "x".repeat(2049), undefined, 5
    ]) assert.equal(parseStatement(bad, proof.proof), undefined, String(bad).slice(0, 40));
});
