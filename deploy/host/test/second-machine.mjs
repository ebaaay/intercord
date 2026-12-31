// The members of second-machine.sh. They sign in through the product's sign-in
// service, of which only Discord is simulated, and use the real gateway.
//   key FILE                 the public key of the sign-in service
//   use CODE CLIENTS         fill a new community, the owner comes first
//   record FILE              what every member sees and may do
//   after CLIENTS            one more post, and what the members' apps keep
//   continue CLIENTS         the restored community goes on where the backup ended
//   compare DIRECTORY        the records of both machines
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { startDiscordIssuer } from "../../../services/identity/fixtures/issuer/discordAcceptance.mjs";
import { challenge, local } from "../../../services/identity/test/productPeer.mjs";
import { call, readSettings } from "./gateway.mjs";

const [action, file, clientsFile] = process.argv.slice(2);
const sha256 = value => createHash("sha256").update(value).digest();
const save = (name, value) => writeFileSync(name, JSON.stringify(value, null, 1) + "\n");
const load = name => JSON.parse(readFileSync(name, "utf8"));

// The sign-in service belongs to neither machine. These invented keys stand for
// the ones that whoever runs it has kept.
const keys = { signingSeed: sha256("invented signing seed"), memberKey: sha256("invented member key") };
const actors = ["alice", "bob", "carol", "dave", "erin"];
const discordId = actor => String(810000000000000001n + BigInt(actors.indexOf(actor)));
const bit = place => String(1n << BigInt(place));
const [KICK, BAN, AUDIT, VIEW, SEND, MANAGE_MESSAGES, TIMEOUT] = [1, 2, 7, 10, 11, 13, 40].map(bit);
const picture = Buffer.concat(Array.from({ length: 30_000 }, (_, n) => sha256("invented file " + n)));

let origin, id, base, issuer, issuerName;
async function open() {
    const settings = readSettings(process.env.HOST_SETTINGS ?? "/etc/intercord-host/host.env");
    ({ origin, id } = settings);
    base = "/v1/communities/" + id;
    issuerName = settings.issuer.slice(8);
    issuer = await startDiscordIssuer({
        host: issuerName, keys, destination: { name: "Retro Games", domain: origin.slice(8), origin, communityId: id },
        extraPeople: actors.map(name => [name, { id: discordId(name), username: name }])
    });
}

// A member's app waits as long as the host says.
async function ask(credential, method, path, body) {
    for (;;) {
        const answer = await call(origin, method, path.startsWith("/api/") ? path : base + path, body, credential);
        if (answer.status !== 429) return answer;
        await delay(answer.body.retryAfterMs ?? answer.body.retry_after * 1000);
    }
}
async function must(...request) {
    const { status, body } = await ask(...request);
    assert.ok(status < 300, `${request.slice(1, 3).join(" ")}: ${status} ${JSON.stringify(body)}`);
    return body;
}

async function signIn(actor) {
    const verifier = randomBytes(32).toString("base64url");
    const service = async (route, fields) => {
        const { status, body } = await local({ ca: issuer.ca, port: issuer.port, servername: issuerName }, "/v1/native/" + route,
            { "content-type": "application/json" }, JSON.stringify(fields));
        assert.equal(status, 200, route);
        return JSON.parse(body);
    };
    const started = await service("attempts", { origin, community_id: id, challenge: challenge(verifier), intent: "join" });
    await issuer.pair(started.pairing_handle, actor);
    const { proof, member_id: member } = await service("redeem", { request_id: started.request_id, verifier });
    const { status, body } = await ask(undefined, "POST", "/membership/resume", { proof });
    return { member, status, credential: body.credential, offer: body };
}
const join = ({ admission, revision }, invite) =>
    ask(undefined, "POST", "/membership/join", { admission, revision, ...invite && { invite } });

async function use(code) {
    const people = {};
    for (const actor of actors) {
        const { member, offer } = await signIn(actor);
        const { status, body } = await join(offer, actor === "alice" ? code : undefined);
        assert.equal(status, 200, actor);
        people[actor] = { member, credential: body.credential };
    }
    const as = (actor, ...request) => must(people[actor].credential, ...request);
    const request_id = () => randomUUID();

    // Roles in an order that is not the one in which they were made.
    const role = async (name, color, permissions) =>
        (await as("alice", "POST", "/role-settings", { requestId: request_id(), name, color, hoist: true, permissions })).role.id;
    const helper = await role("Helper", "#33aa55", "0");
    const moderator = await role("Moderator", "#3355aa", String([KICK, BAN, AUDIT, TIMEOUT].reduce((all, one) => all | BigInt(one), 0n)));
    await as("alice", "PUT", "/role-settings/order", { requestId: request_id(), from: [helper, moderator], to: [moderator, helper] });
    await as("alice", "PATCH", "/role-settings/" + helper,
        { requestId: request_id(), from: { name: "Helper", permissions: "0" }, to: { name: "Night Helper", permissions: MANAGE_MESSAGES } });
    const { buckets } = await as("alice", "GET", "/directory");
    const generation = actor => buckets.flatMap(({ members }) => members).find(({ id }) => id === people[actor].member).generation;
    const give = (actor, role, give) => as("alice", "PUT", "/role-settings/members/" + people[actor].member,
        { requestId: request_id(), generation: generation(actor), role, give });
    await give("alice", moderator, true);
    await give("carol", helper, true);
    await give("dave", helper, true);
    await give("dave", helper, false);

    const channel = async (name, type, parent, more) =>
        (await as("alice", "POST", "/channel-settings", { name, type, parent, request_id: request_id(), ...more })).channel;
    const lounge = await channel("Lounge", "category", null);
    const crew = await channel("crew", "text", lounge, { private: true });
    const notices = await channel("notices", "text", lounge);
    await channel("talk", "voice", lounge);
    const allow = (target, type, id, change) => as("alice", "PATCH", "/channel-permissions/" + target,
        { request_id: request_id(), changes: [{ type, id, from: { allow: "0", deny: "0" }, to: { allow: "0", deny: "0", ...change } }] });
    await allow(crew, "role", helper, { allow: VIEW });
    await allow(notices, "role", "everyone", { deny: SEND });
    await allow(notices, "member", people.carol.member, { allow: SEND });
    await as("alice", "PATCH", "/channel-settings/" + notices, { request_id: request_id(), changes: { topic: { from: null, to: "Who plays when" } } });

    // More than one page, by everyone in turn.
    const post = async (actor, content, more, where = "general") =>
        (await as(actor, "POST", `/channels/${where}/messages`, { content, nonce: request_id(), ...more })).id;
    const messages = "/channels/general/messages/";
    const first = [];
    for (let n = 0; n < 60; n++) first.push(await post(actors[n % 5], "Round " + (n + 1)));
    const { attachment } = await as("dave", "POST", "/attachments",
        { channel: "general", nonce: request_id(), filename: "map.bin", contentType: "application/octet-stream", data: picture.toString("base64") });
    await post("dave", "The map", { attachments: [attachment.id] });
    await as("bob", "PATCH", messages + first[1], { content: "Round 2, corrected", nonce: request_id() });
    const answered = await post("carol", "Which round?", { replyTo: first[1] });
    const gone = await post("bob", "Take this back");
    await post("alice", "Why?", { replyTo: gone });
    await as("bob", "DELETE", messages + gone, { nonce: request_id() });
    await as("carol", "DELETE", messages + first[4], { nonce: request_id() });
    await post("alice", `<@${discordId("carol")}> and @everyone, round 61 is next`);
    for (const [actor, emoji] of [["alice", "🎲"], ["carol", "🎲"], ["dave", "👾"]])
        await as(actor, "PUT", `${messages}${answered}/reactions/${encodeURIComponent(emoji)}/@me`);
    for (const target of [first[9], answered]) await as("alice", "PUT", "/channels/general/pins/" + target);
    await post("carol", "Only for the crew", {}, crew);
    await post("carol", "We start at nine", {}, notices);
    await as("alice", "POST", "/invites", { max_uses: 5, max_age: 604_800, request_id: request_id() });

    // Alice moderates, then hands the community over and stays a moderator.
    const target = actor => ({ target: people[actor].member, request_id: request_id() });
    await as("alice", "POST", "/bans", { ...target("erin"), reason: "Sold invented prizes" });
    await as("alice", "POST", "/moderation/timeouts",
        { ...target("dave"), target_generation: generation("dave"), duration_seconds: 2_419_200, reason: "Too loud" });
    const { revision } = await as("alice", "GET", "/ownership");
    await as("bob", "POST", "/ownership/consent", { revision });
    await as("alice", "POST", "/ownership/transfer", { ...target("bob"), target_generation: generation("bob"), revision });
    // The highest number before the backup belongs to a message that is gone.
    const last = await post("bob", "I own this now");
    await as("bob", "DELETE", messages + last, { nonce: request_id() });
    return Object.fromEntries(actors.map(actor => [actor, people[actor].credential]));
}

// One member's view. What a member may not see is recorded as the refusal.
async function view({ credential, member }, channels) {
    const seen = async (...request) => {
        const { status, body } = await ask(credential, ...request);
        assert.ok(status === 200 || status === 403, `${request.join(" ")}: ${status}`);
        return status === 200 ? body : { status };
    };
    const directory = await seen("GET", "/directory");
    const result = { member, directory, channels: {} };
    for (const part of ["ownership", "role-settings", "roles", "settings", "bans", "moderation/timeouts", "invites", "read-state"])
        result[part] = await seen("GET", "/" + part);
    const { discordApi, memberDiscordApi = discordApi } = (await must(undefined, "GET", ""));
    result.guild = await seen("GET", "/api/v10/guilds/" + memberDiscordApi.guildId);
    result.audit = await seen("GET", "/audit-log");
    assert.ok(!result.audit.next, "The audit log needs a second page");
    for (const [name, channel] of channels) {
        const path = "/channels/" + channel, pages = [];
        for (let cursor = ""; cursor !== undefined;) {
            const page = await seen("GET", `${path}/messages?with=reactions,pins,mentions${cursor}`);
            pages.unshift(...page.messages ?? [page]);
            cursor = page.nextCursor ? "&cursor=" + page.nextCursor : undefined;
        }
        const entry = result.channels[name] = {
            settings: await seen("GET", "/channel-settings/" + channel),
            permissions: await seen("GET", "/channel-permissions/" + channel),
            messages: pages, pins: await seen("GET", path + "/pins"),
            // Only who may post learns that there is no such message to answer.
            post: (await ask(credential, "POST", path + "/messages", { content: "?", nonce: randomUUID(), replyTo: "msg-999999999" })).status
        };
        for (const message of pages) {
            for (const { emoji } of message.reactions ?? [])
                (entry.reactors ??= {})[emoji] = await seen("GET", `${path}/messages/${message.id}/reactions/${encodeURIComponent(emoji)}`);
            for (const file of message.attachments ?? []) {
                const { attachment } = await seen("GET", "/attachments/" + file.id);
                const bytes = Buffer.from(attachment.data, "base64");
                (entry.files ??= []).push({ ...attachment, data: undefined, size: bytes.length, sha256: sha256(bytes).toString("hex") });
            }
        }
    }
    return result;
}

async function record() {
    const people = {};
    for (const actor of actors) people[actor] = await signIn(actor);
    const channels = new Map();
    for (const { credential } of Object.values(people)) {
        if (!credential) continue;
        for (const { id, name, type } of (await must(credential, "GET", "/directory")).head.channels)
            if (type === "text") channels.set(name, id);
    }
    const result = { machine: readFileSync("/etc/machine-id", "utf8").trim(), boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), members: {} };
    for (const [actor, person] of Object.entries(people)) {
        const { member, status, credential, offer } = person;
        result.members[actor] = credential ? await view(person, channels) :
            { member, resume: status, state: offer.state, join: offer.admission && (await join(offer)).status };
    }
    return result;
}

// Two records can be equal and both be wrong, so the first one is also compared
// with what the members did.
function expect({ members }) {
    const { alice, bob, carol, dave, erin } = members;
    const of = (person, channel) => person.channels[channel];
    assert.equal(bob.ownership.owner, bob.member);
    assert.deepEqual(bob["role-settings"].roles.map(({ name, permissions }) => [name, permissions]).slice(0, 2),
        [["Moderator", String(BigInt(KICK) | BigInt(BAN) | BigInt(AUDIT) | BigInt(TIMEOUT))], ["Night Helper", MANAGE_MESSAGES]]);
    const roles = Object.fromEntries(bob.directory.buckets.flatMap(bucket => bucket.members).map(({ id, roleIds }) => [id, roleIds.length]));
    assert.deepEqual(roles, { [alice.member]: 1, [bob.member]: 0, [carol.member]: 1, [dave.member]: 0 });
    // Who may read and who may post, in this order.
    const reads = channel => [alice, bob, carol, dave].map(person => of(person, channel).messages[0]?.status ?? 200);
    const posts = channel => [alice, bob, carol, dave].map(person => of(person, channel).post === 403);
    assert.deepEqual([reads("general"), posts("general")], [[200, 200, 200, 200], [false, false, false, true]]);
    assert.deepEqual([reads("crew"), posts("crew")], [[403, 200, 200, 403], [true, false, false, true]]);
    assert.deepEqual([reads("notices"), posts("notices")], [[200, 200, 200, 200], [true, false, false, true]]);
    assert.deepEqual([erin.credential, erin.join ?? erin.resume], [undefined, 403], "The ban does not hold");
    assert.deepEqual(bob.bans.bans.map(({ member, reason }) => [member, reason]), [[erin.member, "Sold invented prizes"]]);
    assert.deepEqual(bob["moderation/timeouts"].timeouts.map(({ member }) => member), [dave.member]);

    const { messages, pins, reactors, files } = of(bob, "general");
    const rounds = Array.from({ length: 60 }, (_, n) => n === 1 ? "Round 2, corrected" : "Round " + (n + 1)).toSpliced(4, 1);
    assert.deepEqual(messages.map(({ content }) => content),
        [...rounds, "The map", "Which round?", "Why?", `<@${discordId("carol")}> and @everyone, round 61 is next`]);
    const [map, question, why, ping] = messages.slice(-4);
    assert.deepEqual(ping.mentions, { everyone: true, members: [carol.member], roles: [] });
    assert.ok(messages[1].editedAt && question.replyTo === messages[1].id && why.parentDeleted);
    assert.deepEqual(question.reactions.map(({ emoji, count }) => [emoji, count]), [["🎲", 2], ["👾", 1]]);
    assert.deepEqual(reactors["🎲"].members, [alice.member, carol.member].sort());
    assert.deepEqual(pins.pins.map(({ message }) => message.id), [question.id, messages.find(({ content }) => content === "Round 10").id]);
    assert.deepEqual([map.attachments.length, files[0].size, files[0].sha256], [1, picture.length, sha256(picture).toString("hex")]);
    const audit = new Set(alice.audit.entries.map(entry => entry.action_type));
    for (const type of [1, 10, 11, 13, 22, 24, 25, 30, 31, 40]) assert.ok(audit.has(type), "No audit entry of type " + type);
    assert.deepEqual(carol.audit, { status: 403 });
}

// Every place in which two records differ.
function differences(one, two, place = "") {
    if (Object.is(one, two)) return [];
    if (one === null || two === null || typeof one !== "object" || typeof two !== "object") return [place];
    return [...new Set([...Object.keys(one), ...Object.keys(two)])].flatMap(key => differences(one[key], two[key], place + "/" + key));
}

function compare(folder) {
    const [one, two] = ["first", "second"].map(name => load(`${folder}/${name}/seen.json`));
    assert.ok(one.machine !== two.machine && one.boot !== two.boot, "This is the same machine");
    expect(one);
    const unlike = differences(one.members, two.members);
    assert.deepEqual(unlike, [], "The restored community differs");
    console.log(`${Object.keys(one.members).length} people see the same, ${JSON.stringify(one.members).length} characters in all.`);
    // Each planted mistake shows where it was made.
    for (const [fault, place] of Object.entries({
        override: /^\/carol\/channels\/notices\/post$/, owner: /^\/bob\/ownership\/owner$/,
        messages: /^\/dave\/channels\/general\/messages\/20\/content$/, ban: /^\/erin\/(?:resume|join)$/
    })) {
        const found = differences(one.members, load(`${folder}/second/fault-${fault}.json`).members);
        assert.ok(found.some(entry => place.test(entry)), `The planted mistake "${fault}" was not noticed: ${found}`);
        console.log(`A mistake in "${fault}" was noticed in ${found.length} places, such as ${found.find(entry => place.test(entry))}.`);
    }
}

const next = async () => {
    const { credential } = await signIn("carol");
    const body = { content: "One more round", nonce: randomUUID() };
    return { credential, message: await must(credential, "POST", "/channels/general/messages", body) };
};
const reads = async credential => (await ask(credential, "GET", "/channels/general/messages")).status;

if (action === "compare") compare(file);
else {
    if (action !== "key") await open();
    if (action === "key") {
        const { publicKey, close } = await startDiscordIssuer({ keys });
        writeFileSync(file, publicKey);
        await close();
    } else if (action === "use") {
        save(clientsFile, { credentials: await use(file) });
    } else if (action === "record") {
        save(file, await record());
    } else if (action === "after") {
        const { credentials } = load(file), { credential, message } = await next();
        assert.deepEqual([await reads(credential), await reads(credentials.erin)], [200, 401]);
        save(file, { credentials: { ...credentials, carol: credential }, next: message.id, at: Date.now() });
    } else if (action === "continue") {
        const { credentials, next: expected, at } = load(file);
        for (const [actor, credential] of Object.entries(credentials)) assert.equal(await reads(credential), 401, "The old session of " + actor);
        const { credential, message } = await next();
        assert.equal(message.id, expected, "The numbers of the messages do not go on");
        const { messages } = await must(credential, "GET", "/channels/general/messages");
        assert.deepEqual(messages.at(-1), message);
        // A session lasts 15 minutes, so a younger one is refused because it is of the old machine.
        console.log(`Old sessions are refused after ${Math.round((Date.now() - at) / 60_000)} minutes, and the next message is ${message.id}, as it was on the first machine.`);
    } else throw new Error("Unknown action");
    await issuer?.close();
}
