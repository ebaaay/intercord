import assert from "node:assert/strict";
import { verify } from "node:crypto";
import { test } from "node:test";

import { profileOf } from "../src/profile.mjs";
import { startIdentity } from "../src/startIdentity.mjs";
import { browser, challenge, enterCode, local, materials, provider, random, scope } from "./productPeer.mjs";

const aliceId = "810000000000000001";
const avatar = "0123456789abcdef0123456789abcdef";

test("a profile field that does not fit is left out", () => {
    const of = fields => profileOf({ username: "ann", global_name: "Ann", avatar, ...fields });
    assert.deepEqual(of({}), { username: "ann", global_name: "Ann", avatar });
    for (const name of ["a", "x".repeat(32), "🙂".repeat(32), "Ann 🙂", "👨\u200d👩\u200d👧", "Ann\u200cSmith", "アン"]) {
        assert.equal(of({ global_name: name }).global_name, name, JSON.stringify(name));
    }
    for (const name of [undefined, null, 5, ["Ann"], "", " ", "x".repeat(33), "An\nn", "An\u0000n", "Ann\u202e", "\u2066Ann",
        "\u200eAnn", "\u061cAnn", "An\u2028n", "An\u2029n", "An\ud800n", "\u200b\u200d", "\u3164", " \u2060 ", "\u2800"]) {
        assert.equal(of({ global_name: name }).global_name, null, JSON.stringify(name));
    }
    for (const username of ["an", "ann.smith_9", "a".repeat(32)]) assert.equal(of({ username }).username, username);
    for (const username of [undefined, "a", "a".repeat(33), "Ann", "@ann", "ann smith", "ann\n", "аnn"]) {
        assert.equal(of({ username }).username, null, JSON.stringify(username));
    }
    assert.equal(of({ avatar: "a_" + avatar }).avatar, "a_" + avatar);
    for (const bad of [undefined, null, "", avatar.slice(1), avatar + "0", avatar.toUpperCase(), "../../" + avatar.slice(6),
        "https://example.test/a.png", avatar + ".png", avatar + "?x=1", "a_a_" + avatar, avatar + "\n"]) {
        assert.equal(of({ avatar: bad }).avatar, null, JSON.stringify(bad));
    }
});

// One sign-in with the real product server. `asks` is the header of an app that
// can carry a profile.
async function signIn(t, person, asks) {
    const { ca, config, keys, publicKey } = materials();
    const peer = await provider(t, config.clientId, config.issuer, {
        extraPeople: [["alice", { id: aliceId, username: "alice", ...person }]]
    });
    const app = await startIdentity(config, keys);
    t.after(app.close);
    const client = { ca, port: app.port };
    const native = (route, fields, headers = {}) => local(client, "/v1/native/" + route,
        { "content-type": "application/json", ...headers }, JSON.stringify(fields));

    async function start(header) {
        const verifier = random();
        const started = await native("attempts", { ...scope, challenge: challenge(verifier), intent: "join" },
            header === undefined ? {} : { "intercord-profile": header });
        assert.equal(started.status, 200);
        const { request_id, pairing_handle: handle } = JSON.parse(started.body);
        return { handle, redeem: () => native("redeem", { request_id, verifier }) };
    }
    const { handle, redeem } = await start(asks);
    const b = browser(client);
    const first = await enterCode(b, handle);
    const redirect = await b.page("/sign-in", { nonce: first.nonce });
    const done = await b.page(await peer.authorize(redirect.location, "alice"));
    assert.equal(done.status, 303);
    const review = await b.page("/pair", { handle });
    assert.ok(review.status === 200 && review.nonce);
    const approved = await b.page("/consent", { nonce: review.nonce, action: "approve" });
    assert.equal(approved.status, 200);
    const redeemed = await redeem();
    assert.equal(redeemed.status, 200);

    // Discord's tokens stay in the service, whatever else now leaves it.
    const seen = [first.body, review.body, approved.body, redeemed.body,
        ...[...review.body, redeemed.body].join("").matchAll(/[\w-]{100,}/g)].join("\n") +
        Buffer.from(redeemed.body.split(".").join("\n"), "base64url").toString();
    assert.ok(peer.secrets.size > 2 && ![...peer.secrets].some(secret => seen.includes(secret)));
    // Another sign-in of the app in this browser, which is still signed in.
    async function again(header) {
        const next = await start(header);
        const page = await b.page("/pair", { handle: next.handle });
        assert.ok(page.status === 200 && page.nonce);
        assert.equal((await b.page("/consent", { nonce: page.nonce, action: "approve" })).status, 200);
        return { review: page.body, answer: JSON.parse((await next.redeem()).body) };
    }
    return { review: review.body, answer: JSON.parse(redeemed.body), publicKey, again };
}

function claimsOf(token, prefix, publicKey) {
    const [head, payload, signature] = token.split(".");
    assert.equal(head, prefix);
    const valid = input => verify(null, Buffer.from(input), publicKey, Buffer.from(signature, "base64url"));
    assert.ok(valid(head + "." + payload));
    assert.ok(!valid("icp2." + payload) || prefix === "icp2");
    assert.ok(!valid("ipr1." + payload) || prefix === "ipr1");
    return JSON.parse(Buffer.from(payload, "base64url"));
}

const person = { global_name: "Ann <b>&\"Smith\"", avatar };
const fourFields = ["community_id", "member_id", "origin", "proof"];

test("the consent page names what the community receives, and exactly that is signed beside the proof", async t => {
    const { review, answer, publicKey } = await signIn(t, person, "1");
    assert.ok(review.includes("This community also receives"));
    assert.ok(review.includes("display name: <bdi>Ann &lt;b&gt;&amp;\"Smith\"</bdi>") && !review.includes("<b>"));
    assert.ok(review.includes("user name: <bdi>@alice</bdi>") && review.includes("Your Discord picture"));
    assert.ok(review.includes("when you leave or are removed") && review.includes("could keep a copy"));
    assert.deepEqual(Object.keys(answer).sort(), [...fourFields, "profile"].sort());

    const proof = claimsOf(answer.proof, "icp2", publicKey);
    // The proof is what it was: no new claim that an older gateway would refuse.
    assert.deepEqual(Object.keys(proof), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
    const profile = claimsOf(answer.profile, "ipr1", publicKey);
    assert.deepEqual(Object.entries(profile), [
        ["iss", proof.iss], ["aud", proof.aud], ["community_id", proof.community_id], ["discord_id", aliceId],
        ["sub", proof.sub], ["jti", proof.jti], ["username", "alice"], ["global_name", person.global_name], ["avatar", avatar]
    ]);
});

test("an app from before gets the answer and the page of before", async t => {
    const { review, answer } = await signIn(t, person, undefined);
    assert.deepEqual(Object.keys(answer).sort(), fourFields);
    assert.ok(!review.includes("also receives") && !review.includes("Smith"));
});

test("any other value of the header asks for nothing", async t => {
    const { review, answer } = await signIn(t, person, "true");
    assert.deepEqual(Object.keys(answer).sort(), fourFields);
    assert.ok(!review.includes("also receives"));
});

test("a hostile name and picture are neither shown nor signed", async t => {
    const hostile = { global_name: "Admin\u202eevil", avatar: "../../" + avatar.slice(6) };
    const { review, answer, publicKey } = await signIn(t, hostile, "1");
    assert.ok(!review.includes("evil") && !review.includes("display name") && !review.includes("Your Discord picture"));
    const profile = claimsOf(answer.profile, "ipr1", publicKey);
    assert.deepEqual([profile.username, profile.global_name, profile.avatar], ["alice", null, null]);
});

test("with no field that fits, nothing is said and nothing is signed", async t => {
    // A name that the sign-in accepts for its own page, but not as a user name.
    const { review, answer } = await signIn(t, { username: "Old Style#1", global_name: null, avatar: null }, "1");
    assert.ok(review.includes("@Old Style#1") && !review.includes("also receives"));
    assert.deepEqual(Object.keys(answer).sort(), fourFields);
});

test("a name and picture are kept only for the app that asked before Discord", async t => {
    const older = await signIn(t, person, undefined);
    const later = await older.again("1");
    assert.deepEqual(Object.keys(later.answer).sort(), fourFields);
    assert.ok(!later.review.includes("also receives") && !later.review.includes("Smith"));
});

test("an app that asked before Discord gets the same profile for another sign-in there", async t => {
    const first = await signIn(t, person, "1");
    const later = await first.again("1");
    const profile = claimsOf(later.answer.profile, "ipr1", first.publicKey);
    assert.deepEqual([profile.global_name, profile.avatar], [person.global_name, avatar]);
    assert.ok((await first.again(undefined)).answer.profile === undefined);
});

// A sign-in that the service refuses, with everything it answered on the way.
async function refused(t, person) {
    const { ca, config, keys } = materials();
    const peer = await provider(t, config.clientId, config.issuer, {
        extraPeople: [["alice", { id: aliceId, username: "alice", ...person }]]
    });
    const app = await startIdentity(config, keys);
    t.after(app.close);
    const client = { ca, port: app.port };
    const native = (route, fields) => local(client, "/v1/native/" + route,
        { "content-type": "application/json", "intercord-profile": "1" }, JSON.stringify(fields));
    const verifier = random();
    const started = await native("attempts", { ...scope, challenge: challenge(verifier), intent: "join" });
    const { request_id, pairing_handle: handle } = JSON.parse(started.body);
    const b = browser(client);
    const first = await enterCode(b, handle);
    const redirect = await b.page("/sign-in", { nonce: first.nonce });
    const done = await b.page(await peer.authorize(redirect.location, "alice"));
    const after = await b.page("/pair");
    const redeemed = await native("redeem", { request_id, verifier });
    return { done, after, redeemed, signedIn: b.jar.has("__Host-IntercordIdentity") };
}

test("a user name that the pages can't show ends the sign-in, and nothing about the account leaves", async t => {
    for (const username of [null, 5, "", " ", "x".repeat(100), "Ann\u202e", "ann" + aliceId]) {
        await t.test(JSON.stringify(username), async t => {
            const { done, after, redeemed, signedIn } = await refused(t, { ...person, username });
            assert.deepEqual([done.status, done.location, signedIn], [303, "/failed", false]);
            assert.deepEqual(JSON.parse(redeemed.body), { state: "pending" });
            const answered = JSON.stringify([done, after, redeemed].map(({ headers, body }) => [headers, body]));
            assert.ok(!answered.includes(aliceId) && !answered.includes("Smith") && !answered.includes(avatar));
        });
    }
});

test("with the display name and picture unusable, the user name alone is passed on", async t => {
    const { review, answer, publicKey } = await signIn(t, { global_name: null, avatar: null }, "1");
    assert.ok(review.includes("user name: <bdi>@alice</bdi>"));
    assert.ok(!review.includes("display name") && !review.includes("Your Discord picture"));
    const profile = claimsOf(answer.profile, "ipr1", publicKey);
    assert.deepEqual([profile.username, profile.global_name, profile.avatar], ["alice", null, null]);
});
