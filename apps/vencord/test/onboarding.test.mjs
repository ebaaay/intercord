import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({ resolve: (name, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { BadRequestResponse, ForbiddenResponse, NonceConflict, NotFoundResponse, RequirementsResponse, TooLargeResponse, UnauthorizedResponse, UnreadyResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse } = await import("../plugin/rateLimit.ts");
const { requestJson } = await import("../plugin/hostTransport.ts");
const { resolveCommunity } = await import("../plugin/discover.ts");
const { channelNumber, withNumbers } = await import("../plugin/membershipOnboarding.ts");
hooks.deregister();

const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
const alice = "m_" + "A".repeat(43), credential = "c".repeat(43), visit = "00000000-0000-4000-8000-000000000001";
const guildId = "123456789012345678", path = "/api/v10/guilds/" + guildId + "/onboarding";

const option = more => ({ id: "4", title: "Arcade", description: null, channel_ids: ["2"], role_ids: [], ...more });
const prompt = more => ({ id: "3", type: 0, title: "What do you play?", single_select: true, required: true, in_onboarding: true, options: [option()], ...more });
const questions = more => ({ guild_id: guildId, mode: 0, enabled: true, intercord_revision: 4, default_channel_ids: ["1"], prompts: [prompt()], ...more });
const mine = more => ({
    guild_id: guildId, intercord_id: alice, enabled: true, pending: true, onboarding_responses: ["4"], added_channel_ids: ["5"], removed_channel_ids: [],
    show_all_channels: false, channel_ids: ["1", "2", "5"], revision: 0, onboarding_revision: 4, ...more
});
const question = { id: "3", title: "What do you play?", menu: false, single: true, required: true, joining: true, answers: [{ id: "4", title: "Arcade", channels: ["2"] }] };
const own = { enabled: true, pending: true, answers: ["4"], added: ["5"], removed: [], all: false, channels: ["1", "2", "5"], revision: 0, of: 4 };
const wishes = { answers: ["4"], added: [], removed: ["1"], all: false }, setup = { enabled: true, defaults: ["1"], questions: [question] };
const answer = { action: "answer", wishes, revision: 0, of: 4 }, save = { action: "save", setup, revision: 4 }, read = { action: "read" };

async function signedIn(reply) {
    const requests = [], limits = [], sender = new EventEmitter();
    const membership = createDesktopMembership({
        anonymous: { discover: async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } }) },
        connect: () => assert.fail("Unexpected anonymous request"), configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: alice, proof: "proof", format: "icp2" }),
        async request(target, { signal: _signal, ...request }) {
            assert.equal(target, origin, "nothing may go to another host");
            if (request.path === base + "/membership/resume") return { metadata: { origin, community_id: id, member_id: alice, remaining_ms: 60_000 }, credential };
            assert.equal(request.credential, credential);
            requests.push([request.method, request.path, request.body]);
            limits.push(request.limit);
            return reply(request);
        }
    });
    await membership.observe({ sender }, visit, "101", "intercord.test/retro");
    membership.action(sender, visit, "resume", origin, id);
    while (membership.status(sender, visit).state === "pending") await setImmediate();
    return {
        requests, limits, state: () => membership.status(sender, visit).state,
        act: action => membership.onboarding(sender, visit, { guildId, ...action })
    };
}
// What the host answers to both reads.
const host = (first = questions(), second = mine()) => ({ path: asked }) => asked === path ? first : second;

test("both reads come together, in the form that the screens use", async () => {
    const more = { type: 1, options: [option({ description: "Coin-op", emoji: { id: null, name: "🕹️", animated: false } }), option({ id: "6", emoji: { id: "9", name: "frog", animated: true } })] };
    const { act, requests, limits } = await signedIn(host(questions({ below_requirements: false, prompts: [prompt(more)], later: 1 })));
    assert.deepEqual(await act(read), { state: "read", own, onboarding: {
        enabled: true, below: false, defaults: ["1"], revision: 4, questions: [{ ...question, menu: true, answers: [
            { id: "4", title: "Arcade", channels: ["2"], description: "Coin-op", emoji: { name: "🕹️", animated: false } },
            { id: "6", title: "Arcade", channels: ["2"], emoji: { id: "9", name: "frog", animated: true } }
        ] }]
    } });
    assert.deepEqual(requests, [["GET", path, undefined], ["GET", path + "-responses", undefined]]);
    assert.deepEqual(limits, [192 * 1024, 16 * 1024], "as large as docs/onboarding.md allows");
});

test("an answer and a save are the host's own requests, without anything that this client does not know", async () => {
    const { act, requests } = await signedIn(({ path: asked }) => asked === path ? questions() : mine({ pending: false, revision: 1 }));
    assert.deepEqual(await act(answer), { state: "answered", own: { ...own, pending: false, revision: 1 } });
    const emojis = [{ title: "New", channels: ["2", "7"], description: "Text", emoji: { id: "9", name: "frog", animated: false } }, { title: "Other", channels: ["2"], emoji: { name: "🕹️", animated: false } }];
    assert.equal((await act({ ...save, setup: { ...setup, questions: [{ ...question, id: undefined, menu: true, answers: emojis }] } })).state, "saved");
    assert.deepEqual(requests, [
        ["PUT", path + "-responses", { onboarding_responses: ["4"], added_channel_ids: [], removed_channel_ids: ["1"], show_all_channels: false, revision: 0, onboarding_revision: 4 }],
        ["PUT", path, { enabled: true, mode: 0, default_channel_ids: ["1"], intercord_revision: 4, prompts: [{
            type: 1, title: "What do you play?", single_select: true, required: true, in_onboarding: true,
            options: [{ title: "New", description: "Text", channel_ids: ["2", "7"], emoji_id: "9" }, { title: "Other", channel_ids: ["2"], emoji_name: "🕹️" }]
        }] }]
    ]);
});

test("nothing wrong is sent", async () => {
    const { act, requests, state } = await signedIn(assert.fail);
    const asking = change => ({ ...save, setup: { ...setup, questions: [{ ...question, ...change }] } }), replying = change => asking({ answers: [{ ...question.answers[0], ...change }] });
    for (const bad of [
        {}, { action: "ban" }, { action: "read", guildId: "1/../2" }, { action: "answer" }, { action: "save" }, { ...answer, of: -1 }, { ...answer, guildId: "0" },
        { ...answer, wishes: { ...wishes, added: ["1", "1"] } }, { ...answer, wishes: { ...wishes, answers: ["x"] } }, { ...answer, wishes: { ...wishes, all: 1 } },
        { ...answer, wishes: { ...wishes, answers: Array.from({ length: 31 }, (_, n) => String(n + 1)) } },
        { ...save, revision: 1.5 }, { ...save, setup: { ...setup, defaults: ["general"] } }, { ...save, setup: { ...setup, questions: Array.from({ length: 4 }, () => question) } },
        asking({ title: "" }), asking({ title: "a".repeat(101) }), asking({ title: "a\u202eb" }), asking({ answers: [] }), asking({ required: undefined }), asking({ answers: Array.from({ length: 11 }, () => question.answers[0]) }),
        replying({ channels: [] }), replying({ title: "a".repeat(51) }), replying({ description: "a".repeat(101) }), replying({ emoji: { name: "frog", animated: false } }), replying({ emoji: { id: "x", name: "frog" } })
    ]) assert.deepEqual(await act(bad), { state: "invalid" }, JSON.stringify(bad).slice(0, 120));
    assert.equal(requests.length, 0);
    assert.equal(state(), "active");
});

test("an answer of the host that breaks a rule counts as none", async () => {
    const asked = change => questions({ prompts: [prompt(change)] }), answered = change => asked({ options: [option(change)] });
    for (const first of [
        null, [], questions({ guild_id: "1" }), questions({ mode: 1 }), questions({ enabled: 1 }), questions({ intercord_revision: -1 }), questions({ default_channel_ids: ["1", "1"] }),
        questions({ default_channel_ids: ["general"] }), questions({ below_requirements: null }), questions({ prompts: Array.from({ length: 4 }, (_, n) => prompt({ id: String(10 + n), options: [option({ id: String(20 + n) })] })) }),
        questions({ prompts: [prompt(), prompt({ id: "9" })] }), asked({ type: 2 }), asked({ title: "a\nb" }), asked({ title: "a".repeat(101) }), asked({ options: [] }), asked({ required: null }),
        answered({ id: "3" }), answered({ role_ids: ["8"] }), answered({ title: " " }), answered({ title: "a".repeat(51) }), answered({ description: "a".repeat(101) }), answered({ description: "" }), answered({ channel_ids: null }),
        answered({ emoji: { id: null, name: "frog", animated: false } }), answered({ emoji: { id: null, name: "🕹️", animated: true } }), answered({ emoji: { id: "9", name: "a b", animated: false } })
    ]) assert.deepEqual(await (await signedIn(host(first))).act(read), { state: "unclear" }, JSON.stringify(first)?.slice(0, 200));
    for (const second of [
        mine({ intercord_id: "m_" + "B".repeat(43) }), mine({ guild_id: "1" }), mine({ enabled: false }), mine({ enabled: false, pending: false }), mine({ channel_ids: undefined }),
        mine({ show_all_channels: undefined }), mine({ added_channel_ids: ["x"] }), mine({ revision: "0" }), mine({ onboarding_revision: null })
    ]) {
        assert.deepEqual(await (await signedIn(host(questions(), second))).act(read), { state: "unclear" }, JSON.stringify(second).slice(0, 200));
        assert.deepEqual(await (await signedIn(() => second)).act(answer), { state: "unclear" });
    }
    const off = mine({ enabled: false, pending: false, channel_ids: null });
    assert.equal((await (await signedIn(host(questions(), off))).act(read)).own.channels, null);
});

test("every refusal has its own result, and only a revoked session signs out", async () => {
    for (const [error, state, after = "active"] of [
        [new ForbiddenResponse(), "denied"], [new NotFoundResponse(), "gone"], [new NonceConflict(), "conflict"], [new RequirementsResponse(), "below"], [new BadRequestResponse(), "invalid"],
        [new TooLargeResponse(), "invalid"], [new UnreadyResponse(), "unclear"], [new Error("offline"), "unclear"], [new UnauthorizedResponse(), "unauthorized", "disconnected"]
    ]) for (const action of [save, answer, read]) {
        const session = await signedIn(() => { throw error; });
        assert.deepEqual(await session.act(action), { state });
        assert.equal(session.state(), after);
    }
    const limited = await signedIn(() => { throw new RateLimitedResponse({ retryAfterMs: 1500, slowmode: false }); });
    assert.deepEqual(await limited.act(answer), { state: "limited", seconds: 2 });
});

test("the transport tells too few channels from another wrong save", async t => {
    const send = async (code, { method = "PUT", to = path, member = true } = {}) => {
        t.mock.method(https, "request", (_options, reply) => Object.assign(new EventEmitter(), {
            end() { reply(Object.assign(Readable.from([Buffer.from(JSON.stringify({ code }))]), { statusCode: 400, headers: { "content-type": "application/json" } })); }
        }));
        return requestJson({ method, path: to }, AbortSignal.timeout(5000), 1024, undefined, credential, member).catch(error => error instanceof RequirementsResponse);
    };
    assert.deepEqual([await send(350000), await send(350001), await send(50035), await send("350000")], [true, true, false, false]);
    assert.deepEqual([await send(350000, { to: path + "-responses" }), await send(350000, { method: "GET" }), await send(350000, { member: false })], [false, false, false]);
});

test("a host offers it only with the exact capability and its Discord ID", async () => {
    const one = { version: 1 }, full = {
        id, name: "Retro", membership: { version: 1, direct: true }, historyPagination: one, memberMessageActions: one, memberDirectory: one,
        memberDiscordApi: { version: 1, guildId }, memberOnboarding: one
    };
    const offered = async change => (await resolveCommunity("intercord.test/retro", async (_host, path) =>
        path.startsWith("/.well-known") ? { version: 1, origin, default: "retro", communities: { retro: id } } : { ...full, ...change })).onboarding;
    assert.deepEqual(await offered({}), { guildId });
    for (const change of [{ memberOnboarding: undefined }, { memberOnboarding: { version: 2 } }, { memberOnboarding: { version: 1, roles: true } }, { memberDiscordApi: undefined },
        { memberDiscordApi: { version: 1, guildId: "x" } }, { memberDirectory: undefined }]) assert.equal(await offered(change), undefined, JSON.stringify(change));
});

test("channels get the host's number, and only where onboarding needs it", () => {
    // Calculated apart from this code, in the way that docs/onboarding.md describes.
    assert.equal(channelNumber("https://intercord.test", "retro-computing", "general"), "1130926578299527681");
    assert.notEqual(channelNumber("https://intercord.test", "retro", "general"), channelNumber("https://other.test", "retro", "general"));
    const community = { origin, id, channels: [{ id: "general", name: "general" }] };
    assert.equal(withNumbers(community), community);
    // The guild's number of the host's own rule, as desktop.mjs has it.
    const guild = String((createHash("sha256").update(JSON.stringify(["intercord-id-v1", origin, id, "community", id])).digest().readBigUInt64BE() >> 4n) + 1n);
    assert.deepEqual(withNumbers({ ...community, onboarding: { guildId } }), { ...community, onboarding: undefined }, "another rule for numbers must not hide every channel");
    assert.deepEqual(withNumbers({ ...community, onboarding: { guildId: guild } }).channels, [{ id: "general", name: "general", number: channelNumber(origin, id, "general") }]);
});
