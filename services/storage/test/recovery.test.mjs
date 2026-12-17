import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// One synthetic recovery point. This is a test oracle, not a Rust adapter,
// a credential verifier or a format for importing live backups.
const golden = readFileSync(new URL("../fixtures/recovery-v1.json", import.meta.url));
const expected = { origin: "https://chat.example", communityId: "retro", issuer: "https://identity.example" };
const tables = ["roles", "members", "invites", "channels", "messages", "audit"];
const invalid = { message: "Invalid recovery fixture" };

function check(condition) {
    if (!condition) throw new Error(invalid.message);
}

function fields(row, names) {
    const keys = names.split(" ");
    check(row && typeof row === "object" && !Array.isArray(row) &&
        Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)));
}

function id(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function bits(value) {
    return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n;
}

function index(rows, validate) {
    check(Array.isArray(rows));
    const result = new Map();
    for (const row of rows) {
        check(id(row?.id) && !result.has(row.id));
        validate(row);
        result.set(row.id, row);
    }
    return result;
}

function nonceKey({ channelId, authorId, nonce }) {
    return JSON.stringify([channelId, authorId, nonce]); // Within one fixed scope.
}

// Build in isolation. No destination or live authority is mutated even if
// validation fails on the last row. Keep permission inputs, not cached grants.
function rebuild(data) {
    fields(data, "version scope issuer ownerId " + tables.join(" "));
    const { scope, issuer, ownerId } = data;
    fields(scope, "origin communityId");
    check(data.version === 1 && scope.origin === expected.origin &&
        scope.communityId === expected.communityId && issuer === expected.issuer);

    const roles = index(data.roles, role => {
        fields(role, "id permissions");
        check(bits(role.permissions));
    });
    check(roles.has("everyone"));
    const bindings = new Map();
    const members = index(data.members, member => {
        fields(member, "id subject status generation roleIds");
        check(member.id !== "guest" && id(member.subject) && !bindings.has(member.subject));
        check(["active", "departed"].includes(member.status) && Number.isSafeInteger(member.generation) && member.generation > 0);
        check(Array.isArray(member.roleIds) && new Set(member.roleIds).size === member.roleIds.length &&
            member.roleIds.every(key => key !== "everyone" && roles.has(key)));
        bindings.set(member.subject, member.id); // One independently pinned issuer.
    });
    check(members.get(ownerId)?.status === "active");
    const unaudited = new Map();
    const invites = index(data.invites, invite => {
        fields(invite, "id uses redeemedBy");
        check(Number.isSafeInteger(invite.uses) && invite.uses > 0 && Array.isArray(invite.redeemedBy) &&
            invite.redeemedBy.length <= invite.uses && invite.redeemedBy.every(key => members.has(key)));
        const pending = new Set(invite.redeemedBy);
        check(pending.size === invite.redeemedBy.length);
        unaudited.set(invite.id, pending);
    });
    const channels = index(data.channels, channel => {
        fields(channel, "id permissionOverwrites");
        index(channel.permissionOverwrites, rule => {
            fields(rule, "id type allow deny");
            check(rule.type === "role" && roles.has(rule.id) && bits(rule.allow) && bits(rule.deny) &&
                (BigInt(rule.allow) & BigInt(rule.deny)) === 0n);
        });
    });
    const nonces = new Map();
    let last = 0n;
    const messages = index(data.messages, row => {
        const deleted = row.deleted === true;
        fields(row, "id channelId authorId nonce requestHash " + (deleted ? "deleted" : "content"));
        check(bits(row.id) && BigInt(row.id) > last && channels.has(row.channelId) && members.has(row.authorId));
        last = BigInt(row.id);
        check(deleted || (typeof row.content === "string" && row.content.length > 0));
        // The original fingerprint is opaque. A tombstone keeps it, not the body.
        check(typeof row.requestHash === "string" && /^[0-9a-f]{64}$/.test(row.requestHash));
        check(id(row.nonce) && !nonces.has(nonceKey(row)));
        nonces.set(nonceKey(row), row.id);
    });
    const audit = index(data.audit, event => {
        fields(event, "id action memberId target");
        const { action, memberId, target } = event;
        check(members.has(memberId));
        if (action === "invite-used") check(unaudited.get(target)?.delete(memberId));
        else if (action === "message-deleted") check(messages.get(target)?.deleted);
        else check(action === "member-left" && target === memberId);
    });
    for (const pending of unaudited.values()) check(pending.size === 0);
    return { scope, issuer, ownerId, roles, members, invites, channels, messages, audit, bindings, nonces, sessions: new Map() };
}

function encode(data) {
    return Buffer.from(JSON.stringify(data, null, 2) + "\n");
}

function snapshot(source) {
    const { scope, issuer, ownerId } = source;
    const data = { version: 1, scope, issuer, ownerId };
    for (const key of tables) data[key] = [...source[key].values()];
    rebuild(data); // Reject unexpected nested fields before returning any bytes.
    return encode(data);
}

function restore(bytes) {
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    // Only the fixture encoder's spelling is accepted, including one final LF.
    // This also rejects duplicate object keys that JSON.parse would collapse.
    check(encode(data).equals(bytes));
    return rebuild(data);
}

test("one recovery point preserves identity, departure, invite use and policy but no live session", () => {
    const source = restore(golden);
    source.sessions.set("synthetic-session-digest", "alice");
    source.pending = { credential: "synthetic-credential", proof: "synthetic-proof" };
    assert.equal(source.sessions.get("synthetic-session-digest"), "alice");

    const bytes = snapshot(source);
    assert.ok(bytes.equals(golden));
    for (const marker of ["synthetic-session-digest", "synthetic-credential", "synthetic-proof"]) {
        assert.ok(!bytes.includes(marker));
    }
    const fresh = restore(bytes);
    assert.equal(fresh.sessions.size, 0);
    assert.equal(fresh.ownerId, "mina");
    assert.equal(fresh.bindings.get("user-2"), "alice");
    assert.equal(fresh.members.get("alice").status, "active");
    assert.equal(fresh.bindings.get("user-3"), "bob");
    assert.equal(fresh.members.get("bob").status, "departed");
    assert.equal(fresh.members.get("bob").generation, 2);
    const invite = fresh.invites.get("one-use");
    assert.deepEqual(invite.redeemedBy, ["bob"]);
    assert.equal(invite.uses - invite.redeemedBy.length, 0);
    assert.deepEqual(fresh.members.get("alice").roleIds, ["player"]);
    assert.equal(fresh.roles.get("player").permissions, "2048");
    assert.deepEqual(fresh.channels.get("announcements").permissionOverwrites,
        [{ type: "role", id: "everyone", allow: "0", deny: "2048" }]);
    assert.deepEqual([...fresh.audit.values()].map(row => row.action), ["invite-used", "message-deleted", "member-left"]);
});

test("a shared nonce preserves two authors and a deleted post keeps only its retry record", () => {
    const fresh = restore(snapshot(restore(golden)));
    const lookup = (authorId, nonce) => fresh.messages.get(fresh.nonces.get(nonceKey({ channelId: "general", authorId, nonce })));
    const first = lookup("alice", "move");
    const second = lookup("bob", "move");
    assert.deepEqual([first.id, first.authorId, first.content], ["9007199254740992", "alice", "First move."]);
    assert.deepEqual([second.id, second.authorId, second.content], ["9007199254740993", "bob", "Your turn."]);
    const removed = lookup("alice", "undo");
    assert.equal(removed.id, "9007199254740994");
    assert.equal(removed.deleted, true);
    assert.ok(!Object.hasOwn(removed, "content"));
    assert.equal(removed.requestHash, "b4df0c43b59cfbb146d94d5610850a72afbd6844486643b3e025e7eee9891af2");

    // Pin this fixture's audit entry without assuming the actor must be the author.
    assert.deepEqual([...fresh.audit.values()].filter(row => row.action === "message-deleted"), [
        { id: "e2", action: "message-deleted", memberId: "alice", target: removed.id }
    ]);
});

test("wrong scope, duplicate keys, dangling references and an invalid final event reject the entire model", () => {
    for (const change of [
        d => d.version++,
        d => d.scope.origin = "https://other.example",
        d => d.scope.communityId = "arcade",
        d => d.issuer = "https://other.example",
        d => d.ownerId = "bob",
        d => d.members.push({ ...d.members[1], subject: "user-4" }),
        d => d.members[2].subject = "user-2",
        d => d.members[1].roleIds.push("missing"),
        d => d.invites[0].redeemedBy.push("alice"),
        d => d.messages[1].authorId = "missing",
        d => d.messages[1].authorId = "alice",
        d => d.messages[2].content = "must not be restored",
        d => d.sessions = [],
        d => Object.assign(d.audit.at(-1), { memberId: "missing", target: "missing" })
    ]) {
        const data = JSON.parse(golden);
        change(data);
        assert.throws(() => restore(encode(data)), invalid);
    }
    const repeated = golden.toString().replace('"version": 1', '"version": 1, "version": 1');
    assert.throws(() => restore(Buffer.from(repeated)), invalid);
    assert.throws(() => restore(golden.subarray(0, -3)), SyntaxError);
    const source = restore(golden);
    source.members.get("bob").credential = "synthetic-credential";
    assert.throws(() => snapshot(source), invalid);
});

test("each invite redemption needs exactly one matching audit event", () => {
    const data = JSON.parse(golden);
    const [event] = data.audit;
    // Bob left and now rejoins using the same second invite as Alice.
    Object.assign(data.members.find(row => row.id === "bob"), { status: "active", generation: 3 });
    data.invites.push({ id: "second", uses: 2, redeemedBy: ["alice", "bob"] });
    data.audit.push({ ...event, id: "e4", memberId: "alice", target: "second" });
    data.audit.push({ ...event, id: "e5", target: "second" });
    const bytes = encode(data);
    assert.deepEqual(snapshot(restore(bytes)), bytes);

    const missing = structuredClone(data);
    missing.audit.shift();
    assert.throws(() => restore(encode(missing)), invalid);
    const duplicate = structuredClone(data);
    duplicate.audit.push({ ...event, id: "e6" });
    assert.throws(() => restore(encode(duplicate)), invalid);
    // Matching totals alone miss a duplicate of one pair and the loss of another.
    data.audit.at(-1).target = event.target;
    assert.throws(() => restore(encode(data)), invalid);
});
