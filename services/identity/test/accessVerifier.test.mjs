import assert from "node:assert/strict";
import { constants, generateKeyPairSync, sign } from "node:crypto";
import { Server } from "node:net";
import test from "node:test";

// Ephemeral keys and invented claims only. Nothing is read from the environment.
const start = 1_800_000_000;
const issuer = "https://fixture-team.cloudflareaccess.com";
const audience = "a".repeat(64);
const headerName = "cf-access-jwt-assertion";

function signer(kid) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    return {
        jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
        sign: (data, padding) => sign("sha256", Buffer.from(data), { key: privateKey, padding }).toString("base64url")
    };
}

const current = signer("1".repeat(64)), previous = signer("2".repeat(64));
const header = { alg: "RS256", kid: current.jwk.kid, typ: "JWT" };
const claims = {
    iss: issuer, aud: [audience], type: "app", sub: "12345678-1234-4567-8123-123456789012",
    iat: start, nbf: start, exp: start + 3600
};

function config() {
    return {
        issuer, audience, keys: [{ ...current.jwk }, { ...previous.jwk }],
        keysExpireAt: start + 3600, nowSeconds: () => start
    };
}

function encode(value) {
    return Buffer.from(value).toString("base64url");
}

function signed(body = claims, jose = header, key = current, padding = constants.RSA_PKCS1_PADDING) {
    const part = value => encode(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    const data = part(jose) + "." + part(body);
    return data + "." + key.sign(data, padding);
}

const assertion = signed();
const headers = token => ({ [headerName]: [token] });

function offline(name, run) {
    test("access: " + name, async t => {
        const deny = () => { throw new Error("Unexpected side effect"); };
        const calls = [t.mock.method(globalThis, "fetch", deny), t.mock.method(Server.prototype, "listen", deny)];
        for (const name of ["log", "info", "warn", "error", "debug"]) calls.push(t.mock.method(console, name, deny));
        t.after(() => assert.ok(calls.every(call => call.mock.callCount() === 0)));
        const { createAccessVerifier } = await import("../src/accessVerifier.mjs");
        run(createAccessVerifier);
    });
}

offline("status only, current and previous keys, immutable snapshot and repeated requests", create => {
    const options = config();
    const verify = create(options);
    const rotated = signed(claims, { ...header, kid: previous.jwk.kid }, previous);
    options.issuer = "https://other.cloudflareaccess.com";
    options.audience = "b".repeat(64);
    options.keys[0].n = previous.jwk.n;
    options.keys.pop();
    options.keysExpireAt = start;
    options.nowSeconds = () => start + 5000;
    assert.equal(verify(headers(assertion)), true);
    assert.equal(verify(headers(rotated)), true);
    assert.equal(verify(headers(assertion)), true);
    const fresh = create({ ...config(), keys: [current.jwk] });
    assert.equal(fresh(headers(rotated)), false);
    assert.equal(fresh(headers(assertion)), true);
});

offline("accept only one distinct assertion header, never joined values or cookies", create => {
    const verify = create(config());
    for (const input of [
        undefined, null, {}, Object.create(headers(assertion)), { cookie: ["CF_Authorization=" + assertion] },
        { [headerName]: assertion }, { [headerName]: [] }, { [headerName]: [assertion, assertion] },
        { ...headers(assertion), "Cf-Access-Jwt-Assertion": [assertion] },
        headers(assertion + ", " + assertion), headers(null), headers({}), headers(["nested"]),
        headers("Bearer " + assertion), headers(" " + assertion), headers(assertion + "\n")
    ]) assert.equal(verify(input), false);
    assert.equal(verify({ cookie: ["unrelated=1"], ...headers(assertion) }), true);
});

offline("pinned key and algorithm verify the original signed bytes", create => {
    const verify = create(config());
    const [head, body, signature] = assertion.split(".");
    for (const token of [
        head + "." + encode(JSON.stringify({ ...claims, country: "US" })) + "." + signature,
        head + "." + body + "." + signature.slice(2), signed(claims, header, previous),
        signed(claims, header, current, constants.RSA_PKCS1_PSS_PADDING),
        ...[
            { alg: "none" }, { alg: "PS256" }, { alg: "HS256" }, { typ: "at+jwt" }, { typ: null },
            { kid: "f".repeat(64) }, { kid: [header.kid] }, { kid: undefined }, { crit: ["custom"] },
            { jku: "https://keys.example" }, { jwk: current.jwk }
        ].map(change => signed(claims, { ...header, ...change }))
    ]) assert.equal(verify(headers(token)), false);
    assert.equal(verify(headers(assertion)), true);
});

offline("generic JWT media type is optional and does not replace signed application checks", create => {
    const verify = create(config());
    for (const typ of [undefined, "jwt", "JwT", "application/JWT", "APPLICATION/jwt"]) {
        const jose = { ...header, typ };
        assert.equal(verify(headers(signed(claims, jose))), true);
        assert.equal(verify(headers(signed(claims, jose, previous))), false);
        assert.equal(verify(headers(signed({ ...claims, type: "org" }, jose))), false);
    }
    for (const typ of [false, ["JWT"], {}, "", " JWT", "JWT\n", "application/jwt; charset=utf-8", "application/at+jwt", "ＪＷＴ"]) {
        assert.equal(verify(headers(signed(claims, { ...header, typ }))), false);
    }
    const minimal = { alg: header.alg, kid: header.kid };
    for (const extra of ["crit", "b64", "cty", "jku", "jwk", "x5u", "x5c", "x5t", "x5t#S256", "other"]) {
        assert.equal(verify(headers(signed(claims, { ...minimal, [extra]: null }))), false);
    }
    const [head] = signed(claims, minimal).split(".");
    const [, body, signature] = assertion.split(".");
    assert.equal(verify(headers(head + "." + body + "." + signature)), false);
});

offline("identity-shaped application token for this exact team and one application only", create => {
    const verify = create(config());
    for (const change of [
        { iss: issuer + "/" }, { iss: "https://other.cloudflareaccess.com" }, { iss: undefined },
        { aud: [audience, "b".repeat(64)] }, { aud: ["b".repeat(64)] }, { aud: audience }, { aud: undefined },
        { type: "org" }, { type: undefined }, { sub: "" }, { sub: undefined }, { sub: 1 }, { sub: " " },
        { common_name: "service" }, { sub: "", common_name: "service", nbf: undefined }
    ]) assert.equal(verify(headers(signed({ ...claims, ...change }))), false);
    const extended = { ...claims, custom: { groups: ["[{}]\"foo:bar\""] } };
    assert.equal(verify(headers(signed(JSON.stringify(extended, null, 2)))), true);
});

offline("all time claims required; no skew, no grace, shorter intervals allowed", create => {
    const verify = create(config());
    for (const field of ["iat", "exp", "nbf"]) {
        for (const bad of [undefined, null, 0, -1, String(claims[field]), claims[field] - 0.5, Number.MAX_SAFE_INTEGER + 1]) {
            assert.equal(verify(headers(signed({ ...claims, [field]: bad }))), false);
        }
    }
    for (const change of [
        { iat: start + 1 }, { nbf: start + 1 }, { exp: start + 3601 }, { iat: start - 1 },
        { iat: start - 100, nbf: start - 100, exp: start }
    ]) assert.equal(verify(headers(signed({ ...claims, ...change }))), false);
    let now = start;
    const check = create({ ...config(), nowSeconds: () => now });
    const brief = headers(signed({ ...claims, nbf: start - 5, exp: start + 2 }));
    assert.equal(check(brief), true);
    now++;
    assert.equal(check(brief), true);
    now++;
    assert.equal(check(brief), false);
    assert.equal(check(headers(signed({ ...claims, nbf: now }))), true);
});

offline("key deadline and unreliable wall clock retire the snapshot", create => {
    for (const invalid of [
        () => start + 10, () => start + 8, () => NaN, () => { throw new Error("private"); },
        () => Promise.reject(new Error("private"))
    ]) {
        let clock = () => start;
        const verify = create({ ...config(), keysExpireAt: start + 10, nowSeconds: () => clock() });
        assert.equal(verify(headers(assertion)), true);
        clock = () => start + 9;
        assert.equal(verify(headers(assertion)), true);
        clock = invalid;
        assert.equal(verify(headers(assertion)), false);
        clock = () => start + 9;
        assert.equal(verify(headers(assertion)), false);
    }
});

offline("bounded, canonical compact encoding and unambiguous top-level JSON", create => {
    const verify = create(config());
    const [head, body, sig] = assertion.split(".");
    // A 2048-bit signature ends with four unused bits. Alter only that padding.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = sig.slice(0, -1) + alphabet[alphabet.indexOf(sig.at(-1)) + 1];
    assert.deepEqual(Buffer.from(sig, "base64url"), Buffer.from(alias, "base64url"));
    const maxBody = Math.floor((8192 - head.length - sig.length - 2) * 3 / 4);
    const within = signed(JSON.stringify(claims).padEnd(maxBody));
    const over = signed(JSON.stringify(claims).padEnd(maxBody + 1));
    assert.equal(within.length, 8192);
    assert.equal(over.length, 8193);
    assert.equal(verify(headers(within)), true);
    assert.equal(verify(headers(signed(claims, JSON.stringify(header).padEnd(384)))), true);
    const duplicate = (record, prefix) => "{" + prefix + "," + JSON.stringify(record).slice(1);
    for (const token of [
        "", ".", "..", assertion + ".", head + "." + body, assertion + "=", head + "." + body + "." + alias,
        signed(null), signed([]), signed("{"), signed(claims, null), signed(claims, []),
        signed(duplicate(claims, '"i\\u0073s":"ignored"')), signed(claims, duplicate(header, '"alg":"other"')),
        signed(Buffer.concat([Buffer.from('{"other":"'), Buffer.of(255), Buffer.from('",' + JSON.stringify(claims).slice(1))])),
        over, signed({ ...claims, data: [[[[[[[[0]]]]]]]] }), signed(claims, JSON.stringify(header).padEnd(385))
    ]) assert.equal(verify(headers(token)), false);
    assert.equal(verify(headers(assertion)), true);
});

offline("reject ambiguous configuration, stale snapshots and unsupported keys before use", create => {
    const key = current.jwk;
    const invalidKeys = [
        { kty: "EC" }, { use: "enc" }, { alg: "RS512" }, { kid: "short" }, { d: "private" }, { e: "Aw" },
        { n: key.n + "=" }, { n: encode(Buffer.alloc(128, 255)) }, { n: encode(Buffer.alloc(513, 255)) },
        { n: encode(Buffer.concat([Buffer.of(0), Buffer.from(key.n, "base64url")])) }
    ];
    for (const options of [
        undefined, Object.create(config()), { ...config(), fetch: () => {} },
        ...[
            { issuer: "https://fixture-team.cloudflareaccess.com.example" }, { issuer: issuer + "/" },
            { issuer: "http://fixture-team.cloudflareaccess.com" }, { issuer: "https://user@fixture-team.cloudflareaccess.com" },
            { audience: "" }, { audience: [audience] }, { nowSeconds: undefined }, { nowSeconds: () => start * 1000 },
            { nowSeconds: () => Promise.reject(new Error("private")) }, { keysExpireAt: start }, { keysExpireAt: start + 3601 },
            { keys: [] }, { keys: [key, key] },
            { keys: [key, previous.jwk, { ...key, kid: "3".repeat(64) }] },
            ...invalidKeys.map(change => ({ keys: [{ ...key, ...change }] }))
        ].map(change => ({ ...config(), ...change }))
    ]) assert.throws(() => create(options), { message: "Invalid Access verifier configuration" });
});
