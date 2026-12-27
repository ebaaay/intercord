import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import {
    native, ordinary, address, alice, bob, carol, aliceVisit, bobVisit, carolVisit, origin, id, first, base, fixture,
    historyCursor
} from "./desktopFixture.mjs";
import { defaultDiscordId, encodeProof, makeOffer, makeProof, wireFormats } from "./identityWireFixture.mjs";

async function waitFor(event, visit, expected) {
    for (let i = 0; i < 40; i++) {
        await setImmediate();
        const result = await native.status(event, visit);
        if (result.state !== "pending") return assert.deepEqual(result, expected);
    }
    assert.fail("still pending");
}

async function signIn(event, visit, member, state = "inactive") {
    const account = member === alice ? "101" : member === bob ? "102" : "103";
    assert.deepEqual(await native.observe(event, visit, account, address), first);
    assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
    await waitFor(event, visit, { state, memberId: member });
}

async function join(event, visit, member) {
    assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
    await waitFor(event, visit, { state: "active", memberId: member });
    const directory = await native.community(event, address, visit);
    assert.equal(directory.memberId, member);
    assert.equal(directory.canSend, true);
    return directory;
}

test("two independent native owners authenticate, join separately and read both authors without sharing a credential", async t => {
    const { requests, members, sessions } = fixture(t);
    const a = { sender: new EventEmitter() }, b = { sender: new EventEmitter() };
    await signIn(a, aliceVisit, alice);
    assert.equal(members.size, 0);
    await assert.rejects(native.community(a, address, aliceVisit));
    assert.equal((await join(a, aliceVisit, alice)).members.length, 1);
    await signIn(b, bobVisit, bob);
    assert.equal(members.size, 1);
    assert.equal((await join(b, bobVisit, bob)).members.length, 2);
    const before = requests.length;
    await assert.rejects(native.community(b, address, aliceVisit));
    await assert.rejects(native.history(a, address, origin, "other", "general", aliceVisit));
    await assert.rejects(native.send(a, address, origin, id, "general", "hey", "same", "parent", undefined, aliceVisit));
    assert.equal(requests.length, before);
    const thread = [address, origin, id, "general"];
    const one = await native.send(a, ...thread, "hello", "same", undefined, undefined, aliceVisit);
    const two = await native.send(b, ...thread, "hi", "same", undefined, undefined, bobVisit);
    assert.deepEqual([one.authorId, two.authorId], [alice, bob]);
    assert.deepEqual(await native.history(a, ...thread, aliceVisit), [one, two]);
    assert.deepEqual(await native.history(b, ...thread, bobVisit), [one, two]);
    assert.equal(await native.signOut(a, aliceVisit), true);
    assert.equal(sessions.size, 1);
    assert.deepEqual(await native.status(a, aliceVisit), { state: "disconnected" });
    await assert.rejects(native.history(a, ...thread, aliceVisit));
    assert.deepEqual(await native.history(b, ...thread, bobVisit), [one, two]);
    await signIn(a, aliceVisit, alice, "active");
    assert.equal(requests.filter(r => r.path.endsWith("/join")).length, 2);
    assert.deepEqual((await native.community(a, address, aliceVisit)).members.map(({ id }) => id), [alice, bob]);
    assert.deepEqual(await native.history(a, ...thread, aliceVisit), [one, two]);
    a.sender.emit("destroyed");
    await assert.rejects(native.history(a, ...thread, aliceVisit));
    await native.close(b, bobVisit);
});

test("an ordinary build cannot select a test issuer or fall back from required membership", async t => {
    const { metadata, requests } = fixture(t, { ordinary: true });
    const e = { sender: new EventEmitter() };
    const lookup = () => ordinary.observe(e, aliceVisit, "101", address);
    assert.deepEqual(await lookup(), { state: "unavailable", domain: first.domain, origin, id, name: first.name });
    assert.equal(e.sender.listenerCount("destroyed"), 0);
    assert.deepEqual(await ordinary.signIn(e, aliceVisit, origin, id), { state: "failed" });
    await assert.rejects(ordinary.community(e, address), /Membership required/);
    for (const invalid of [null, { version: 2, direct: true }, { version: 1, direct: 1 },
        { version: 1, direct: true, issuer: "https://operator.example" }]) {
        metadata.membership = invalid;
        assert.deepEqual(await lookup(), { state: "failed" });
    }
    // Naming a sign-in service does not give a build one, not even the lab's.
    for (const issuer of ["https://operator.example", "https://id.intercord.test"]) {
        metadata.membership = { version: 1, direct: true };
        metadata.signIn = { version: 1, issuer };
        assert.equal((await lookup()).state, "unavailable");
        assert.deepEqual(await ordinary.signIn(e, aliceVisit, origin, id), { state: "failed" });
    }
    delete metadata.membership;
    assert.deepEqual(await lookup(), { state: "unsupported" });
    assert.ok(requests.length > 0 && requests.every(r => r.method === "GET" && !r.auth));
    assert.equal(e.sender.listenerCount("destroyed"), 0);
});

test("the lab build accepts only its own issuer and requires membership", async t => {
    const { requests, metadata } = fixture(t);
    const e = { sender: new EventEmitter() };
    metadata.signIn = { version: 1, issuer: "https://id.intercord.test" };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
    metadata.signIn.issuer = "https://signin.example";
    assert.equal((await native.observe(e, aliceVisit, "101", address)).state, "untrusted");
    assert.deepEqual(await native.signIn(e, aliceVisit, origin, id), { state: "failed" });
    assert.ok(requests.every(r => r.method === "GET"));
    assert.equal(e.sender.listenerCount("destroyed"), 0);
});

test("invalid approval and unsupported destination cannot start pairing or join", async t => {
    const { requests, metadata } = fixture(t);
    const e = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(e, aliceVisit, "guest", address), { state: "failed" });
    assert.deepEqual(await native.observe(e, aliceVisit, "101", "other.example"), { state: "failed" });
    assert.equal(requests.length, 0);
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
    assert.deepEqual(await native.signIn(e, aliceVisit, "https://other.example", id), { state: "failed" });
    assert.deepEqual(await native.signIn(e, aliceVisit, origin, "different"), { state: "failed" });
    assert.deepEqual(await native.join(e, aliceVisit, origin, id), { state: "failed" });
    assert.equal(requests.length, 2);
    delete metadata.membership;
    assert.deepEqual(await native.observe(e, bobVisit, "102", address), { state: "failed" });
    assert.equal(e.sender.listenerCount("destroyed"), 0);
});

test("switching accounts during browser pairing cancels the old attempt without waiting for the dialog", async t => {
    const dialog = Promise.withResolvers(), shown = Promise.withResolvers();
    let calls = 0;
    const { requests, attempts } = fixture(t, { pair: signal => {
        if (++calls === 1) {
            shown.resolve(signal);
            return dialog.promise;
        }
    } });
    const e = { sender: new EventEmitter() };
    await native.observe(e, aliceVisit, "101", address);
    await native.signIn(e, aliceVisit, origin, id);
    const signal = await shown.promise;
    await native.observe(e, bobVisit, "102", address);
    await setImmediate();
    assert.equal(signal.aborted, true);
    assert.equal(attempts.size, 0);
    assert.equal(requests.filter(r => r.path.endsWith("/cancel")).length, 1);
    await native.close(e, aliceVisit);
    await native.signIn(e, bobVisit, origin, id);
    // The browser's first completed authorization is Alice, independent of
    // the Discord account ID supplied with this new renderer visit.
    await waitFor(e, bobVisit, { state: "inactive", memberId: alice });
    dialog.resolve();
    await setImmediate();
    assert.equal(requests.filter(r => r.path.endsWith("/redeem")).length, 1);
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
    await native.close(e, bobVisit);
});

test("a delayed grant after cancellation cannot be installed even after returning to the account", async t => {
    const options = { delay: base + "/membership/join" };
    fixture(t, options);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await native.join(e, aliceVisit, origin, id);
    await setImmediate();
    assert.equal(typeof options.release, "function");
    await native.cancel(e, aliceVisit);
    await native.observe(e, bobVisit, "101", address);
    options.release();
    await setImmediate();
    await assert.rejects(native.community(e, address, aliceVisit));
    await assert.rejects(native.community(e, address, bobVisit));
    await native.close(e, bobVisit);
});

test("inactive revision and active credentials have separate, non-renewable native lifetimes", async t => {
    let wall = Date.now();
    t.mock.method(Date, "now", () => wall);
    const { requests } = fixture(t);
    const a = { sender: new EventEmitter() }, b = { sender: new EventEmitter() };
    await signIn(a, aliceVisit, alice);
    await signIn(b, bobVisit, bob);
    await join(b, bobVisit, bob);
    wall += 60_000;
    assert.deepEqual(await native.status(a, aliceVisit), { state: "expired" });
    assert.deepEqual(await native.status(b, bobVisit), { state: "expired" });
    wall -= 60_000;
    assert.deepEqual(await native.join(a, aliceVisit, origin, id), { state: "failed" });
    await assert.rejects(native.history(b, address, origin, id, "general", bobVisit));
    assert.equal(requests.filter(r => r.path.endsWith("/join")).length, 1);
});

test("closed hosts resume existing accounts and require an invite for new members", async t => {
    const { metadata, members, requests } = fixture(t);
    metadata.membership.direct = false;
    members.add(alice);
    const e = { sender: new EventEmitter() };
    for (const [visit, account] of [[aliceVisit, "101"], [bobVisit, "102"]]) {
        assert.deepEqual(await native.observe(e, visit, account, address), { ...first, direct: false });
        await native.signIn(e, visit, origin, id);
        await waitFor(e, visit, visit === aliceVisit ? { state: "active", memberId: alice } : { state: "inactive", memberId: bob });
    }
    assert.deepEqual(await native.join(e, bobVisit, origin, id), { state: "failed" });
    assert.ok(!requests.some(r => r.path.endsWith("/join")));
});

test("an invite admits a new member on a closed host and is sent only with join admission", async t => {
    const invite = Buffer.alloc(32, 9).toString("base64url");
    const { metadata, members, requests } = fixture(t, { invite });
    metadata.membership.direct = false;
    const e = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), { ...first, direct: false });
    await native.signIn(e, aliceVisit, origin, id);
    await waitFor(e, aliceVisit, { state: "inactive", memberId: alice });
    assert.deepEqual(await native.join(e, aliceVisit, origin, id, invite), { state: "pending" });
    await waitFor(e, aliceVisit, { state: "active", memberId: alice });
    const join = requests.find(request => request.path.endsWith("/join"));
    assert.deepEqual(join.body, { admission: join.body.admission, revision: 0, invite });
    assert.ok(members.has(alice));
    assert.equal((await native.community(e, address, aliceVisit)).memberId, alice);
    assert.deepEqual(requests.filter(request => JSON.stringify(request).includes(invite)), [join]);
});

test("an invalid invite cannot admit a closed host member", async t => {
    const { metadata, members, requests } = fixture(t, { invite: Buffer.alloc(32, 9).toString("base64url") });
    metadata.membership.direct = false;
    const e = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), { ...first, direct: false });
    await native.signIn(e, aliceVisit, origin, id);
    await waitFor(e, aliceVisit, { state: "inactive", memberId: alice });
    for (const invalid of [undefined, null, "", "invalid", "A".repeat(42) + "B"]) {
        assert.deepEqual(await native.join(e, aliceVisit, origin, id, invalid), { state: "failed" });
    }
    assert.ok(!requests.some(request => request.path.endsWith("/join")));
    const wrong = Buffer.alloc(32, 10).toString("base64url");
    assert.deepEqual(await native.join(e, aliceVisit, origin, id, wrong), { state: "pending" });
    await waitFor(e, aliceVisit, { state: "failed", reason: "invite" });
    assert.equal(members.size, 0);
    assert.equal(requests.filter(request => request.path.endsWith("/join")).length, 1);
    assert.equal(requests.at(-1).body.invite, wrong);
    await assert.rejects(native.community(e, address, aliceVisit));
});

test("a member manages invites over the member route, and answers keep their meaning", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url"), inviteId = "inv-" + "a".repeat(32);
    const row = { id: inviteId, inviter: alice, created: 1, expires: 2, remaining: 1, max_uses: 1 };
    let answer = [200, { invite: row, code, retry: false }];
    const { requests, metadata, sessions } = fixture(t, { invites: () => answer });
    const e = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first, "an old host names no invites");
    for (const unknown of [{ version: 2 }, { version: 1, extra: 1 }, true, null]) {
        metadata.invites = unknown;
        assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first, "the community still opens");
    }
    metadata.invites = { version: 1 };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), { ...first, invites: true });
    await native.signIn(e, aliceVisit, origin, id);
    await waitFor(e, aliceVisit, { state: "inactive", memberId: alice });
    await assert.rejects(native.createInvite(e, aliceVisit, 60, 1, "r"), /No member session/);
    await native.join(e, aliceVisit, origin, id);
    await waitFor(e, aliceVisit, { state: "active", memberId: alice });
    const created = await native.createInvite(e, aliceVisit, 60, 1, "r");
    assert.deepEqual(structuredClone(created), { state: "created", code,
        invite: { id: inviteId, inviter: alice, created: 1, expires: 2, remaining: 1, maxUses: 1 } });
    assert.equal(sessions.get(requests.at(-1).auth), alice);
    assert.ok(!requests.some(request => JSON.stringify(request).includes(code)), "the client never sends it back");
    for (const [status, body, expected] of [
        [429, { error: "Too Many Requests", retryAfterMs: 5_000, reason: "burst" }, { state: "limited", retryAfterMs: 5_000 }],
        [429, { error: "Too Many Requests" }, { state: "limited" }], [403, {}, { state: "denied" }],
        [422, {}, { state: "refused" }], [503, {}, { state: "unknown" }], [404, {}, { state: "refused" }]
    ]) {
        answer = [status, body];
        assert.deepEqual(await native.createInvite(e, aliceVisit, 60, 1, "r"), expected);
    }
    assert.deepEqual(await native.revokeInvite(e, aliceVisit, inviteId, "r"), { state: "gone" });
    const before = requests.length;
    for (const call of [() => native.invites(e, "bad"), () => native.invites({}, aliceVisit), () => native.createInvite(e, aliceVisit, 60, 1),
        () => native.createInvite(e, aliceVisit, "60", 1, "r"), () => native.revokeInvite(e, aliceVisit, code, "r"), () => native.invites(e, bobVisit)]) {
        await assert.rejects(call());
    }
    assert.equal(requests.length, before);
    assert.deepEqual(await native.status(e, aliceVisit), { state: "active", memberId: alice });
});

test("only a refused invite is called one", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    for (const [joinStatus, direct, expected] of [[503, false, { state: "failed" }], [403, true, { state: "failed" }], [403, false, { state: "failed", reason: "invite" }]]) {
        const { metadata } = fixture(t, { invite: code, joinStatus });
        metadata.membership.direct = direct;
        const e = { sender: new EventEmitter() };
        await native.observe(e, aliceVisit, "101", address);
        await native.signIn(e, aliceVisit, origin, id);
        await waitFor(e, aliceVisit, { state: "inactive", memberId: alice });
        await native.join(e, aliceVisit, origin, id, ...direct ? [] : [code]);
        await waitFor(e, aliceVisit, expected);
    }
});

for (const [label, options] of [
    ["unexpected pairing fields", { begin: { credential: "not-projected" } }],
    ["issuer changes the community", { issuer: { community_id: "other" } }],
    ["issuer returns a local account instead of a pseudonym", { issuer: { member_id: "101" } }],
    ["issuer sends a malformed proof", { issuer: { proof: "not-a-proof" } }],
    ["host substitutes another member", { offer: { member_id: bob } }],
    ["host offers a negative revision", { offer: { revision: -1 } }],
    ["host adds a credential to an inactive offer", { offer: { credential: "not-projected" } }],
    ["host offer already expired", { offer: { remaining_ms: 0 } }]
]) {
    test("no renderer proof or membership for " + label, async t => {
        const { members, requests } = fixture(t, options);
        const e = { sender: new EventEmitter() };
        assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
        assert.deepEqual(await native.signIn(e, aliceVisit, origin, id), { state: "pending" });
        await waitFor(e, aliceVisit, { state: "failed" });
        assert.equal(members.size, 0);
        assert.ok(!requests.some(r => r.auth || r.path.endsWith("/join")));
        if (!options.offer) assert.ok(!requests.some(r => r.path.endsWith("/resume")));
    });
}

function reorder(object, key, index) {
    const entries = Object.entries(object);
    const [entry] = entries.splice(entries.findIndex(([name]) => name === key), 1);
    entries.splice(index, 0, entry);
    return Object.fromEntries(entries);
}

function offerWith(generated, format = generated.format, discordId) {
    const bound = generated.format !== "icp1-unbound";
    const fields = bound
        ? {
            member: generated.fields[0], discordId: generated.fields[1],
            jti: generated.fields[2], issued: generated.fields[3], expires: generated.fields[4]
        }
        : {
            member: generated.fields[0], discordId: defaultDiscordId(generated.fields[0]),
            jti: generated.fields[1], issued: generated.fields[2], expires: generated.fields[3]
        };
    return makeOffer({
        member: fields.member, format,
        discordId: discordId === undefined ? fields.discordId : discordId,
        jti: fields.jti, issued: fields.issued, expires: fields.expires, revision: generated.revision
    }).offer;
}

for (const [format, label, proofPrefix, offerPrefix, bound] of [
    ["icp1-unbound", "pre-#165 unbound", "icp1", "ica1", false],
    ["icp1-bound", "PR-165-era bound", "icp1", "ica1", true],
    ["icp2", "canonical", "icp2", "ica2", true]
]) {
    test(label + " proof produces and accepts its matching offer", async t => {
        const { requests } = fixture(t, {
            proofFormat: format,
            admission: generated => offerWith(generated, format)
        });
        const e = { sender: new EventEmitter() };
        await signIn(e, aliceVisit, alice);
        const resume = requests.find(r => r.path.endsWith("/membership/resume"));
        assert.ok(resume.body.proof.startsWith(proofPrefix + "."));
        const claims = JSON.parse(Buffer.from(resume.body.proof.split(".")[1], "base64url"));
        assert.equal(claims.discord_id, bound ? defaultDiscordId(alice) : undefined);
        assert.equal(Object.keys(claims).length, bound ? 9 : 8);

        await join(e, aliceVisit, alice);
        const admission = requests.find(r => r.path.endsWith("/membership/join")).body.admission;
        assert.ok(admission.startsWith(offerPrefix + "."));
        const fields = JSON.parse(Buffer.from(admission.split(".")[1], "base64url"));
        assert.equal(fields.length, bound ? 6 : 5);
        assert.equal(fields[0], alice);
        if (bound) {
            assert.equal(fields[1], defaultDiscordId(alice));
            assert.equal(fields[5], 0);
        } else {
            assert.equal(fields[4], 0);
        }
    });
}

for (const proofFormat of wireFormats) {
    for (const offerFormat of wireFormats.filter(format => format !== proofFormat)) {
        test("offer validation fails before join for " + proofFormat + " proof with " + offerFormat + " offer", async t => {
            const { requests, members } = fixture(t, {
                proofFormat,
                admission: generated => offerWith(generated, offerFormat)
            });
            const e = { sender: new EventEmitter() };
            assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
            assert.deepEqual(await native.signIn(e, aliceVisit, origin, id), { state: "pending" });
            await waitFor(e, aliceVisit, { state: "failed" });
            assert.equal(members.size, 0);
            assert.ok(requests.some(r => r.path.endsWith("/membership/resume")));
            assert.ok(!requests.some(r => r.path.endsWith("/membership/join")));
            assert.ok(!requests.some(r => r.auth));
        });
    }
}

for (const proofFormat of ["icp1-bound", "icp2"]) {
    for (const [label, discordId] of [
        ["another Discord ID", defaultDiscordId(bob)],
        ["malformed Discord ID", "01"],
        ["null Discord ID", null],
        ["non-string Discord ID", 1]
    ]) {
        test("offer validation fails before join for " + proofFormat + " offer with " + label, async t => {
            const { requests, members } = fixture(t, {
                proofFormat,
                admission: generated => offerWith(generated, proofFormat, discordId)
            });
            const e = { sender: new EventEmitter() };
            assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
            assert.deepEqual(await native.signIn(e, aliceVisit, origin, id), { state: "pending" });
            await waitFor(e, aliceVisit, { state: "failed" });
            assert.equal(members.size, 0);
            assert.ok(requests.some(r => r.path.endsWith("/membership/resume")));
            assert.ok(!requests.some(r => r.path.endsWith("/membership/join")));
            assert.ok(!requests.some(r => r.auth));
        });
    }
}

const unboundProof = makeProof({ member: alice, format: "icp1-unbound" });
for (const [label, corrupt] of [
    ["unknown proof version", generated => "icp3." + generated.proof.split(".").slice(1).join(".")],
    ["legacy claims under the canonical prefix", () => "icp2." + unboundProof.proof.split(".").slice(1).join(".")],
    ["reordered canonical claims", generated => encodeProof("icp2", reorder(generated.claims, "discord_id", 4)).proof],
    ["reordered PR-165-era claims", generated => encodeProof("icp1", reorder(generated.claims, "discord_id", 4)).proof],
    ["missing canonical Discord ID", generated => encodeProof("icp2", Object.fromEntries(Object.entries(generated.claims).filter(([name]) => name !== "discord_id"))).proof],
    ["extra canonical proof claim", generated => encodeProof("icp2", { ...generated.claims, extra: true }).proof],
    ["malformed canonical Discord ID", generated => encodeProof("icp2", { ...generated.claims, discord_id: "01" }).proof],
    ["null canonical Discord ID", generated => encodeProof("icp2", { ...generated.claims, discord_id: null }).proof],
    ["malformed PR-165-era Discord ID", generated => encodeProof("icp1", { ...generated.claims, discord_id: "01" }).proof],
    ["null PR-165-era Discord ID", generated => encodeProof("icp1", { ...generated.claims, discord_id: null }).proof],
    ["reordered pre-#165 claims", () => encodeProof("icp1", reorder(unboundProof.claims, "sub", 2)).proof],
    ["extra pre-#165 proof claim", () => encodeProof("icp1", { ...unboundProof.claims, extra: true }).proof]
]) {
    test("client rejects a versioned proof before resume: " + label, async t => {
        const { requests } = fixture(t, { proof: corrupt });
        const e = { sender: new EventEmitter() };
        assert.deepEqual(await native.observe(e, aliceVisit, "101", address), first);
        assert.deepEqual(await native.signIn(e, aliceVisit, origin, id), { state: "pending" });
        await waitFor(e, aliceVisit, { state: "failed" });
        assert.ok(!requests.some(r => r.path.endsWith("/membership/resume")));
        assert.ok(!requests.some(r => r.path.endsWith("/membership/join")));
        assert.ok(!requests.some(r => r.auth || r.path.endsWith("/join")));
    });
}

test("a host cannot substitute an active grant for another actor", async t => {
    const { requests } = fixture(t, { grant: { member_id: bob } });
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await native.join(e, aliceVisit, origin, id);
    await waitFor(e, aliceVisit, { state: "failed" });
    await assert.rejects(native.community(e, address, aliceVisit));
    assert.ok(!requests.some(r => r.auth));
});

test("a changed destination cannot receive an authorized request and retires the old view", async t => {
    const { discovery, requests } = fixture(t);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const before = requests.length;
    discovery.origin = "https://other.test";
    await assert.rejects(native.community(e, address, aliceVisit));
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
    await assert.rejects(native.history(e, address, origin, id, "general", aliceVisit));
    assert.ok(!requests.slice(before).some(r => r.auth));
});

for (const [label, edit] of [["name", { name: "Renamed Games" }], ["join policy", { membership: { version: 1, direct: false } }]]) {
    test("a " + label + " changed before the Join click needs a new prompt", async t => {
        const { metadata, members, requests } = fixture(t);
        const e = { sender: new EventEmitter() };
        await signIn(e, aliceVisit, alice);
        Object.assign(metadata, edit);
        assert.deepEqual(await native.join(e, aliceVisit, origin, id), { state: "pending" });
        await waitFor(e, aliceVisit, { state: "failed" });
        assert.equal(members.size, 0);
        assert.ok(!requests.some(r => r.path.endsWith("/membership/join")));
    });
}

test("revoked history stops the private view; no retries as an anonymous or lab guest", async t => {
    const { sessions, requests } = fixture(t);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    sessions.clear();
    const before = requests.length;
    assert.equal(await native.history(e, address, origin, id, "general", aliceVisit), "revoked");
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
    await assert.rejects(native.send(e, address, origin, id, "general", "late", "n", undefined, undefined, aliceVisit));
    assert.equal(requests.length, before + 1);
    assert.ok(requests.at(-1).auth);
});

test("unconfirmed logout still deletes the device session without claiming a remote revoke", async t => {
    fixture(t, { revokeFailure: true });
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    assert.equal(await native.signOut(e, aliceVisit), false);
    await assert.rejects(native.community(e, address, aliceVisit));
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
});

test("a sender cannot claim a different acknowledgement author or leak its credential in message text", async t => {
    const options = { ack: { authorId: bob } };
    const { members, sessions } = fixture(t, options);
    members.add(bob);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const send = () => native.send(e, address, origin, id, "general", "test", "unique", undefined, undefined, aliceVisit);
    await assert.rejects(send(), /Unexpected member acknowledgement/);
    options.ack = { content: [...sessions.keys()][0].slice(7) };
    await assert.rejects(send(), /Member request failed/);
});

test("a member-only roster cannot name a public Discord user", async t => {
    const options = {};
    fixture(t, options);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    options.member = { discordId: "9001" };
    await assert.rejects(native.community(e, address, aliceVisit));
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
});

test("leaving requires an active session, removes membership and invalidates stale access", async t => {
    const { members, sessions, requests } = fixture(t);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const before = requests.length;
    assert.equal(await native.leave(e, aliceVisit), true);
    assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
    assert.equal(members.has(alice), false);
    assert.equal(sessions.size, 0);
    assert.deepEqual(requests.slice(before).map(({ method, path }) => [method, path]), [["DELETE", base + "/membership"]]);
    await assert.rejects(native.community(e, address, aliceVisit));
    assert.equal(await native.leave(e, aliceVisit), false);
});

for (const leaveStatus of [503, 200]) {
    test("an unexpected leave response retires local access without claiming success: " + leaveStatus, async t => {
        const { members } = fixture(t, { leaveStatus });
        const e = { sender: new EventEmitter() };
        await signIn(e, aliceVisit, alice);
        assert.equal(await native.leave(e, aliceVisit), false);
        await join(e, aliceVisit, alice);
        assert.equal(await native.leave(e, aliceVisit), false);
        assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
        assert.equal(members.has(alice), true);
    });
}

test("a delayed leave cannot revoke a replacement visit or be sent twice", async t => {
    const options = { delay: base + "/membership" };
    const { requests } = fixture(t, options);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const pending = native.leave(e, aliceVisit);
    assert.equal(await native.leave(e, aliceVisit), false);
    await signIn(e, bobVisit, bob);
    await join(e, bobVisit, bob);
    options.release();
    assert.equal(await pending, true);
    assert.equal((await native.community(e, address, bobVisit)).memberId, bob);
    assert.equal(requests.filter(r => r.method === "DELETE").length, 1);
    await native.close(e, bobVisit);
});
async function joinedMembers(t, options = {}) {
    if (options.owner === undefined) options.owner = alice;
    const state = fixture(t, options);
    const a = { sender: new EventEmitter() }, b = { sender: new EventEmitter() };
    await signIn(a, aliceVisit, alice);
    await join(a, aliceVisit, alice);
    await signIn(b, bobVisit, bob);
    await join(b, bobVisit, bob);
    return { state, a, b };
}

test("owner transfer re-reads authoritative state and sends the exact revision and target generation", async t => {
    const { state, a, b } = await joinedMembers(t);
    const { requests } = state;
    assert.deepEqual(await native.ownership(a, aliceVisit), {
        owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }]
    });
    assert.deepEqual(await native.ownership(b, bobVisit), { owner: alice, revision: 0, targets: [] });
    await native.consentOwnership(b, bobVisit, origin, id);

    const before = requests.length;
    assert.deepEqual(await native.transfer(a, aliceVisit, bob), { member: bob, revision: 1, retry: false });
    assert.deepEqual(requests.slice(before).map(({ method, path, body, auth }) => ({ method, path, body, auth })), [
        { method: "GET", path: base + "/ownership", body: undefined, auth: requests[before].auth },
        {
            method: "POST", path: base + "/ownership/transfer",
            body: { target: bob, target_generation: 1, revision: 0 }, auth: requests[before + 1].auth
        }
    ]);
    assert.equal(state.ownershipOwner, bob);
    assert.deepEqual(await native.ownership(a, aliceVisit), { owner: bob, revision: 1, targets: [] });
    assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
    assert.equal((await native.ownership(b, bobVisit)).owner, bob);
});

test("only the authenticated owner can transfer, and the renderer cannot supply versions", async t => {
    const { state, a } = await joinedMembers(t, { owner: bob });
    const before = state.requests.length;
    await assert.rejects(native.transfer(a, aliceVisit, bob), /Not community owner/);
    assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]), [["GET", base + "/ownership"]]);
    assert.ok(!state.requests.some(r => r.method === "POST" && r.path.endsWith("/ownership/transfer")));

    const after = state.requests.length;
    await assert.rejects(native.transfer(a, aliceVisit, bob, { revision: 0 }), /Invalid ownership transfer request/);
    await assert.rejects(native.transfer(a, aliceVisit, "not-a-member"), /Invalid ownership transfer request/);
    await assert.rejects(native.transfer(a, aliceVisit, alice), /Invalid ownership transfer/);
    assert.equal(state.requests.length, after);
});

test("a target must remain in the authoritative candidate list", async t => {
    const { state, a } = await joinedMembers(t, { ownershipTargets: [] });
    const before = state.requests.length;
    await assert.rejects(native.transfer(a, aliceVisit, bob), /Invalid ownership transfer/);
    assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]), [["GET", base + "/ownership"]]);
    assert.ok(!state.requests.some(r => r.method === "POST" && r.path.endsWith("/ownership/transfer")));
});

test("ownership transfer validates response shape, revision and member identity", async t => {
    const variants = [
        { member_id: bob, revision: 2, retry: false },
        { member_id: alice, revision: 1, retry: false },
        { member_id: bob, revision: 1, retry: "no" },
        { member_id: bob, revision: 1 },
        { member_id: bob, revision: 1, retry: false, extra: true }
    ];
    for (const response of variants) {
        const { a, b } = await joinedMembers(t, { ownershipResponse: response });
        await native.consentOwnership(b, bobVisit, origin, id);
        await assert.rejects(native.transfer(a, aliceVisit, bob), /Ownership transfer failed/);
        assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
    }
});

test("stale and denied transfers fail once without retrying and leave the session active", async t => {
    for (const scenario of [
        { name: "stale", options: () => ({ transferStatus: 409 }) },
        { name: "denied", options: () => ({ transferStatus: 403 }) }
    ]) {
        const { state, a, b } = await joinedMembers(t, scenario.options());
        await native.consentOwnership(b, bobVisit, origin, id);
        const before = state.requests.length;
        await assert.rejects(native.transfer(a, aliceVisit, bob));
        assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]), [
            ["GET", base + "/ownership"], ["POST", base + "/ownership/transfer"]
        ]);
        assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
        assert.equal(state.ownershipOwner, alice);
        await setImmediate();
        assert.equal(state.requests.length, before + 2, scenario.name + " must not retry");
    }
});

test("duplicate in-flight transfer submissions are rejected before a second mutation", async t => {
    const options = { delay: base + "/ownership/transfer" };
    const { state, a, b } = await joinedMembers(t, options);
    await native.consentOwnership(b, bobVisit, origin, id);
    const before = state.requests.length;
    const pending = native.transfer(a, aliceVisit, bob);
    await assert.rejects(native.transfer(a, aliceVisit, bob), /already in progress/);
    await setImmediate();
    assert.equal(state.requests.filter(r => r.method === "POST" && r.path === base + "/ownership/transfer").length, 1);
    options.release();
    assert.deepEqual(await pending, { member: bob, revision: 1, retry: false });
    assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]), [
        ["GET", base + "/ownership"], ["POST", base + "/ownership/transfer"]
    ]);
});

test("a revoked transfer response retires the private session without retrying", async t => {
    const { state, a, b } = await joinedMembers(t, { transferStatus: 401 });
    await native.consentOwnership(b, bobVisit, origin, id);
    const before = state.requests.length;
    await assert.rejects(native.transfer(a, aliceVisit, bob));
    assert.deepEqual(await native.status(a, aliceVisit), { state: "disconnected" });
    assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]), [
        ["GET", base + "/ownership"], ["POST", base + "/ownership/transfer"]
    ]);
    await setImmediate();
    assert.equal(state.requests.length, before + 2);
});

test("ownership transfer rejects malformed ownership state without posting", async t => {
    const invalid = [
        { owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }, { member: bob, generation: 2 }] },
        { owner: alice, revision: 0, targets: [{ member: bob, generation: 0 }] },
        { owner: alice, revision: 0, targets: [{ member: bob, generation: -1 }] },
        { owner: alice, revision: 0, targets: [{ member: bob, generation: "1" }] },
        { owner: alice, revision: 0, targets: [{ member: alice, generation: 1 }] },
        { owner: alice, revision: 0, targets: [{ member: bob, generation: 1, extra: true }] },
        { owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }], extra: true },
        { owner: alice, revision: -1, targets: [] },
        { owner: alice, revision: 1.5, targets: [] },
        { owner: "owner", revision: 0, targets: [] }
    ];
    for (const ownershipState of invalid) {
        const { state, a } = await joinedMembers(t, { ownershipState });
        const before = state.requests.length;
        await assert.rejects(native.transfer(a, aliceVisit, bob),
            error => error.message === "Ownership state request failed" && error.cause?.message === "Invalid ownership state");
        assert.deepEqual(state.requests.slice(before).map(({ method, path }) => [method, path]),
            [["GET", base + "/ownership"]]);
        assert.equal(state.consents.size, 0);
    }
});

test("member history pagination authenticates each page, forwards opaque cursors and keeps departed authors off the roster", async t => {
    const departed = "m_" + Buffer.alloc(32, 9).toString("base64url");
    const row = (sequence, authorId = alice) => ({
        id: "msg-" + sequence, authorId, content: "seeded " + sequence, createdAt: "2026-12-01T12:00:00.000Z"
    });
    const latest = {
        messages: Array.from({ length: 50 }, (_, index) => row(51 + index, index === 5 ? departed : alice)),
        authors: [alice, departed], nextCursor: historyCursor(51)
    };
    const older = { messages: [row(1, departed), row(2)], authors: [departed, alice], nextCursor: null };
    const queries = [];
    const { requests, sessions } = fixture(t, {
        historyPagination: true,
        historyPage(query) {
            queries.push(query);
            if (query === "limit=50") return latest;
            if (query === "limit=50&cursor=" + historyCursor(51)) return older;
            return [400, { error: "Bad Request" }];
        }
    });
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    const directory = await join(e, aliceVisit, alice);
    assert.deepEqual(directory.members.map(({ id }) => id), [alice]);

    const thread = [address, origin, id, "general", aliceVisit];
    const before = requests.length;
    assert.deepEqual(await native.history(e, ...thread), latest);
    assert.equal(queries[0], "limit=50");
    assert.deepEqual(requests.slice(before).map(({ method, path, auth }) =>
        [method, path, auth && sessions.get(auth) === alice]), [
        ["GET", "/v1/channels/general/messages?limit=50", true]
    ]);

    const olderStart = requests.length;
    assert.deepEqual(await native.history(e, ...thread, historyCursor(51)), older);
    assert.equal(queries[1], "limit=50&cursor=" + historyCursor(51));
    assert.deepEqual(requests.slice(olderStart).map(({ method, path, auth }) =>
        [method, path, auth && sessions.get(auth) === alice]), [
        ["GET", "/v1/channels/general/messages?limit=50&cursor=" + historyCursor(51), true]
    ]);
    assert.deepEqual((await native.community(e, address, aliceVisit)).members.map(({ id }) => id), [alice]);
});

test("a denied message keeps the session; only a 401 ends it", async t => {
    for (const [messageStatus, message, state] of [
        [403, /Unexpected HTTP status 403/, { state: "active", memberId: alice }],
        [401, /Member access revoked/, { state: "disconnected" }]
    ]) {
        fixture(t, { messageStatus });
        const e = { sender: new EventEmitter() };
        await signIn(e, aliceVisit, alice);
        await join(e, aliceVisit, alice);
        await assert.rejects(native.send(e, address, origin, id, "general", "hi", "n", undefined, undefined, aliceVisit), message);
        assert.deepEqual(await native.status(e, aliceVisit), state);
    }
});

test("member history pagination revocations disconnect once and invalid cursors never reach the network", async t => {
    for (const status of [401, 403]) {
        const { requests } = fixture(t, { historyPagination: true, historyStatus: status });
        const e = { sender: new EventEmitter() };
        await signIn(e, aliceVisit, alice);
        await join(e, aliceVisit, alice);
        const before = requests.length;
        assert.equal(await native.history(e, address, origin, id, "general", aliceVisit), "revoked");
        assert.deepEqual(await native.status(e, aliceVisit), { state: "disconnected" });
        assert.deepEqual(requests.slice(before).map(({ method, path, auth }) => [method, path, Boolean(auth)]), [
            ["GET", "/v1/channels/general/messages?limit=50", true]
        ]);
        await assert.rejects(native.history(e, address, origin, id, "general", aliceVisit), /No member session/);
        assert.equal(requests.length, before + 1);
    }

    const { requests } = fixture(t, {
        historyPagination: true, historyPage: () => ({ messages: [], authors: [], nextCursor: null })
    });
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const before = requests.length;
    for (const invalid of ["", "mhc1.", historyCursor(0), historyCursor(1) + "=", "msg-1"]) {
        await assert.rejects(native.history(e, address, origin, id, "general", aliceVisit, invalid), /Invalid member history cursor/);
    }
    assert.equal(requests.length, before);
});

test("a history cursor the host no longer accepts comes back as expired and keeps the session", async t => {
    let status = 400;
    fixture(t, { historyPagination: true, historyPage: () => [status, { error: "Bad Request" }] });
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const read = cursor => native.history(e, address, origin, id, "general", aliceVisit, cursor);
    assert.equal(await read(historyCursor(51)), "expired");
    await assert.rejects(read(), /Community request failed/);
    status = 503;
    await assert.rejects(read(historyCursor(51)), /Community request failed/);
    assert.deepEqual(await native.status(e, aliceVisit), { state: "active", memberId: alice });
});

test("member history without the pagination capability keeps the legacy request and response", async t => {
    const { requests } = fixture(t);
    const e = { sender: new EventEmitter() };
    await signIn(e, aliceVisit, alice);
    await join(e, aliceVisit, alice);
    const before = requests.length;
    assert.deepEqual(await native.history(e, address, origin, id, "general", aliceVisit), []);
    assert.deepEqual(requests.slice(before).map(({ method, path }) => [method, path]), [
        ["GET", "/v1/channels/general/messages"]
    ]);
    const after = requests.length;
    await assert.rejects(native.history(e, address, origin, id, "general", aliceVisit, "123"), /Pagination requires Discord history/);
    assert.equal(requests.length, after);
});

test("invalid historyPagination metadata fails membership observation without authenticating", async t => {
    const { requests } = fixture(t, { historyPagination: { version: 2 } });
    const e = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(e, aliceVisit, "101", address), { state: "failed" });
    assert.ok(requests.length > 0 && requests.every(request => request.method === "GET" && !request.auth));
    assert.equal(e.sender.listenerCount("destroyed"), 0);
});

const timeoutPath = base + "/moderation/timeouts";

async function joinedThree(t, options = {}) {
    if (options.owner === undefined) options.owner = alice;
    options.identities ??= [alice, bob, carol];
    const state = fixture(t, options);
    const a = { sender: new EventEmitter() }, b = { sender: new EventEmitter() }, c = { sender: new EventEmitter() };
    await signIn(a, aliceVisit, alice);
    await join(a, aliceVisit, alice);
    await signIn(b, bobVisit, bob);
    await join(b, bobVisit, bob);
    await signIn(c, carolVisit, carol);
    await join(c, carolVisit, carol);
    return { state, a, b, c };
}

const timeout = (target, seconds = 60, more) => ({ kind: "timeout", target, generation: 1, seconds, ...more });
const kick = (target, more) => ({ kind: "kick", target, generation: 1, ...more });
const sent = (state, from) => state.requests.slice(from).map(({ method, path }) => [method, path]);

test("a timeout names one membership, ends its session and shows in the list", async t => {
    const { state, a, b } = await joinedMembers(t);
    const members = [{ member: alice, generation: 1 }, { member: bob, generation: 1 }];
    assert.deepEqual(await native.timeouts(a, aliceVisit), { members, timeouts: [] });
    const bobToken = [...state.sessions].find(([, member]) => member === bob)[0];
    const before = state.requests.length;
    const result = await native.moderate(a, aliceVisit, timeout(bob, 60, { reason: "Spam" }), "timeout-1");
    const { until } = state.timeouts.get(bob);
    assert.deepEqual(result, { state: "done", until });
    assert.deepEqual(sent(state, before), [["POST", timeoutPath]]);
    assert.deepEqual(state.requests[before].body, {
        target: bob, target_generation: 1, duration_seconds: 60, reason: "Spam", request_id: "timeout-1"
    });
    assert.equal(state.members.has(bob), true);
    assert.equal(state.sessions.has(bobToken), false);
    assert.deepEqual(await native.timeouts(a, aliceVisit), { members, timeouts: [{ member: bob, generation: 1, until, revision: 0 }] });
    // A stale grant from another worker is still denied by the durable timeout.
    state.sessions.set(bobToken, bob);
    assert.equal(await native.history(b, address, origin, id, "general", bobVisit), "revoked");
    assert.deepEqual(await native.status(b, bobVisit), { state: "disconnected" });
});

test("an action that no host can accept is never sent", async t => {
    const { state, a } = await joinedMembers(t);
    const before = state.requests.length;
    for (const [action, requestId = "r"] of [
        [timeout(alice)], [kick(alice)], [{ kind: "ban", target: alice }], [timeout("guest")], [timeout(bob, 0)], [timeout(bob, -1)],
        [timeout(bob, 2_419_201)], [timeout(bob, 1.5)], [timeout(bob, "60")], [timeout(bob, true)], [timeout(bob, 60, { generation: 0 })],
        [kick(bob, { generation: undefined })], [kick(bob, { reason: "a\nb" })], [kick(bob, { reason: "" })], [kick(bob, { reason: null })],
        [{ kind: "purge", target: bob }], [{ kind: "toString", target: bob }], [null], [undefined],
        [kick(bob), ""], [kick(bob), "bad id"], [kick(bob), "bad/id"], [kick(bob), "x".repeat(129)], [kick(bob), 1]
    ]) {
        assert.deepEqual(await native.moderate(a, aliceVisit, action, requestId), { state: "invalid" }, JSON.stringify(action));
    }
    await assert.rejects(native.timeouts(a, aliceVisit, { extra: true }), /Invalid timeout observation request/);
    await assert.rejects(native.bans(a, aliceVisit, "guest"), /Invalid ban list request/);
    assert.equal(state.requests.length, before);
});

test("the host decides who may act on whom, and a refusal keeps the session", async t => {
    const { state, a, b, c } = await joinedThree(t, { admins: [bob], moderators: [carol] });
    for (const [actor, visit, action] of [
        [b, bobVisit, timeout(alice)], [b, bobVisit, kick(alice)], [b, bobVisit, kick(carol)], [c, carolVisit, kick(bob)]
    ]) {
        const before = state.requests.length;
        assert.deepEqual(await native.moderate(actor, visit, action, "deny"), { state: "denied" });
        assert.equal(state.requests.length, before + 1);
        assert.equal((await native.status(actor, visit)).state, "active");
    }
    assert.deepEqual([state.members.size, state.kickReceipts.size, state.timeoutReceipts.size], [3, 0, 0]);
    assert.equal((await native.moderate(b, bobVisit, timeout(carol), "staff")).state, "done");
    assert.equal((await native.moderate(a, aliceVisit, kick(bob), "owner")).state, "done");

    const ordinary = await joinedMembers(t);
    assert.equal(await native.timeouts(ordinary.b, bobVisit), undefined);
    assert.deepEqual(await native.moderate(ordinary.b, bobVisit, timeout(alice), "deny"), { state: "denied" });
});

test("a membership that has changed since is a conflict and not another try", async t => {
    const { state, a, b } = await joinedMembers(t);
    const bobToken = [...state.sessions].find(([, member]) => member === bob)[0];
    assert.equal((await native.moderate(a, aliceVisit, timeout(bob), "old")).state, "done");
    state.advanceGeneration(bob);
    const observed = await native.timeouts(a, aliceVisit);
    assert.deepEqual(observed.members.filter(entry => entry.member === bob), [{ member: bob, generation: 2 }]);
    state.sessions.set(bobToken, bob);
    assert.deepEqual(await native.history(b, address, origin, id, "general", bobVisit), []);
    for (const action of [timeout(bob), kick(bob)]) {
        const before = state.requests.length;
        assert.deepEqual(await native.moderate(a, aliceVisit, action, "stale"), { state: "conflict" });
        await setImmediate();
        assert.equal(state.requests.length, before + 1);
    }
    assert.equal(state.members.has(bob), true);
    assert.equal((await native.moderate(a, aliceVisit, kick(bob, { generation: 2 }), "now")).state, "done");
    assert.equal(state.members.has(bob), false);
    assert.equal(await native.history(b, address, origin, id, "general", bobVisit), "revoked");
});

test("a timeout ends by itself and the member stays", async t => {
    const { state, a, b } = await joinedMembers(t);
    const bobToken = [...state.sessions].find(([, member]) => member === bob)[0];
    const { until } = await native.moderate(a, aliceVisit, timeout(bob, 2), "short");
    state.advanceClock(1_000);
    assert.deepEqual((await native.timeouts(a, aliceVisit)).timeouts, [{ member: bob, generation: 1, until, revision: 0 }]);
    state.advanceClock(1_001);
    const after = await native.timeouts(a, aliceVisit);
    assert.deepEqual(after.timeouts, []);
    assert.ok(after.members.some(entry => entry.member === bob && entry.generation === 1));
    state.sessions.set(bobToken, bob);
    assert.deepEqual(await native.history(b, address, origin, id, "general", bobVisit), []);
});

test("the same action with the same request ID happens once, and any other use of the ID conflicts", async t => {
    const { state, a, b } = await joinedThree(t, { owner: alice, moderators: [bob] });
    const first = await native.moderate(a, aliceVisit, timeout(carol), "req-1");
    assert.deepEqual(await native.moderate(a, aliceVisit, timeout(carol), "req-1"), first);
    for (const [actor, visit, action] of [
        [a, aliceVisit, timeout(carol, 61)], [a, aliceVisit, timeout(bob)], [b, bobVisit, timeout(carol)]
    ]) assert.deepEqual(await native.moderate(actor, visit, action, "req-1"), { state: "conflict" });
    assert.equal(state.timeoutReceipts.size, 1);
    assert.equal(state.timeouts.get(carol).revision, 0);
});

test("a malformed list of timeouts is refused", async t => {
    const row = { member: alice, generation: 1 }, entry = { ...row, until: 1, revision: 0 };
    for (const timeoutState of [
        null, { members: [], timeouts: [], extra: true }, { members: "invalid", timeouts: [] },
        { members: [{ ...row, generation: 0 }], timeouts: [] }, { members: [row, row], timeouts: [] },
        { members: [row], timeouts: [{ ...entry, generation: 2 }] }, { members: [row], timeouts: [{ ...entry, member: bob }] },
        { members: [row], timeouts: [{ ...entry, until: 0 }] }, { members: [row], timeouts: [{ ...entry, revision: -1 }] },
        { members: [row], timeouts: [entry, { ...entry, until: 2, revision: 1 }] }
    ]) {
        const { a } = await joinedMembers(t, { timeoutState });
        await assert.rejects(native.timeouts(a, aliceVisit), /Invalid member timeout state/);
        assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
    }
});

test("an answer that proves nothing is unclear, and sending the same again finds out", async t => {
    const until = 1_800_000_000_000, applied = { member_id: bob, target_generation: 1, until, revision: 0, retry: false };
    const kicked = { member_id: bob, target_generation: 1, revision: 2, retry: false };
    const without = (doc, key) => Object.fromEntries(Object.entries(doc).filter(([name]) => name !== key));
    for (const [option, action, good, bad] of [
        ["timeoutResponse", timeout(bob), applied, [{ ...applied, until: 0 }, { ...applied, revision: -1 }, without(applied, "until")]],
        ["kickResponse", kick(bob), kicked, [{ ...kicked, revision: 1 }, { ...kicked, revision: 3 }, without(kicked, "revision")]]
    ]) {
        for (const answer of [
            null, { ...good, member_id: alice }, { ...good, target_generation: 2 }, { ...good, retry: "no" }, { ...good, extra: true },
            without(good, "retry"), ...bad
        ]) {
            const options = { [option]: answer };
            const { state, a } = await joinedMembers(t, options);
            const before = state.requests.length;
            assert.deepEqual(await native.moderate(a, aliceVisit, action, "lost"), { state: "indeterminate" });
            await setImmediate();
            assert.equal(state.requests.length, before + 1);
            assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
            delete options[option];
            assert.equal((await native.moderate(a, aliceVisit, action, "lost")).state, "done");
            assert.equal(state.timeoutReceipts.size + state.kickReceipts.size, 1);
        }
    }
});

test("each HTTP failure has its own meaning, and only an ended session ends", async t => {
    for (const [option, action] of [["timeoutStatus", timeout(bob)], ["kickStatus", kick(bob)]]) {
        for (const [status, expected] of [
            [403, "denied"], [409, "conflict"], [422, "invalid"], [413, "indeterminate"], [503, "indeterminate"], [401, "unauthorized"]
        ]) {
            const { state, a } = await joinedMembers(t, { [option]: status });
            const before = state.requests.length;
            assert.deepEqual(await native.moderate(a, aliceVisit, action, "s"), { state: expected });
            await setImmediate();
            assert.equal(state.requests.length, before + 1);
            assert.equal((await native.status(a, aliceVisit)).state, status === 401 ? "disconnected" : "active");
            if (status === 401) assert.deepEqual(await native.moderate(a, aliceVisit, action, "s"), { state: "unauthorized" });
        }
    }
    const { state, a } = await joinedMembers(t);
    state.sessions.clear();
    await assert.rejects(native.timeouts(a, aliceVisit));
    assert.deepEqual(await native.status(a, aliceVisit), { state: "disconnected" });
});

test("releasing a voice lease accepts the empty success response", async t => {
    const { requests } = fixture(t);
    const event = { sender: new EventEmitter() };
    await signIn(event, aliceVisit, alice);
    await join(event, aliceVisit, alice);
    const lease = { lease: "a".repeat(43), channelId: "voice", seat: "listen", expiresAt: Date.now() + 60_000 };
    assert.equal(await native.voiceLeave(event, aliceVisit, lease), true);
    const { method, path, body } = requests.at(-1);
    assert.deepEqual({ method, path, body }, { method: "DELETE", path: base + "/voice/lease", body: { lease: lease.lease } });
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});

test("a voice grant is accepted only in the bound format and for the leased seat", async t => {
    const expiresAt = Date.now() + 60_000;
    const lease = { lease: "a".repeat(43), channelId: "voice", seat: "publish", expiresAt };
    const valid = { version: 1, grant: "icvg2.e30.c2ln", channel_id: "voice", seat: "publish", expires_at: expiresAt };
    const options = { voiceGrant: valid };
    const { requests } = fixture(t, options);
    const event = { sender: new EventEmitter() };
    await signIn(event, aliceVisit, alice);
    await join(event, aliceVisit, alice);
    assert.deepEqual(await native.voiceGrant(event, aliceVisit, lease),
        { grant: valid.grant, channelId: "voice", seat: "publish", expiresAt });
    const { method, path, body } = requests.at(-1);
    assert.deepEqual({ method, path, body }, { method: "POST", path: base + "/voice/grant", body: { lease: lease.lease } });
    for (const change of [
        // Version 1 grants carried no generation, session or seat ID.
        { grant: "icvg1.e30.c2ln" }, { grant: "icvg2.e30" }, { seat: "listen" }, { channel_id: "other" }, { seat_id: "extra" }
    ]) {
        options.voiceGrant = { ...valid, ...change };
        await assert.rejects(native.voiceGrant(event, aliceVisit, lease), /Voice grant request failed/);
    }
});
