import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const hooks = registerHooks({ resolve: (specifier, context, next) => next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context) });
const load = name => import("../plugin/" + name + ".ts");
const { resolveCommunity } = await load("discover");
const { createAutoMod, ruleProblem } = await load("membershipAutoMod");
const { parseAutoModBlock, autoModTextWrite } = await load("autoModBlock");
const { deliverDraft, changeDraft } = await load("draft");
const { reportLimit, unlessLimited } = await load("rateLimit");
const { ForbiddenResponse, NonceConflict } = await load("chat");
hooks.deregister();

const rule = {
    id: "rule", name: "Fixture rule", enabled: true, trigger_type: 1, keyword_filter: ["fixture"],
    allow_list: [], exempt_roles: [], exempt_channels: []
};

test("only version one on a member host advertises AutoMod", async () => {
    const origin = "https://games.example";
    const metadata = { id: "retro", name: "Fixture", membership: { version: 1, direct: true } };
    const discover = (extra, base = metadata) => resolveCommunity("games.example", async (host, path) => {
        assert.equal(host, "games.example");
        return path === "/.well-known/communities" ? { version: 1, origin, default: "retro", communities: { retro: "retro" } }
            : { ...base, ...extra };
    });
    assert.deepEqual((await discover({ autoModeration: { version: 1 } })).autoModeration, { version: 1 });
    assert.equal((await discover({ autoModeration: { version: 1 } }, { id: "retro", name: "Fixture" })).autoModeration, undefined);
    for (const extra of [{}, { autoModeration: { version: 2 } }, { autoModeration: { version: 1, unexpected: true } }]) {
        assert.equal((await discover(extra)).autoModeration, undefined);
    }
});

test("the rule editor checks server limits", () => {
    assert.equal(ruleProblem(rule), undefined);
    assert.equal(ruleProblem({ ...rule, keyword_filter: ["*" + "🟢".repeat(59)] }), undefined);
    for (const patch of [
        { keyword_filter: [] }, { keyword_filter: ["*\u200b*"] }, { keyword_filter: ["a\tword"] },
        { keyword_filter: ["🟢".repeat(61)] }, { allow_list: Array(101).fill("word") },
        { name: "a".repeat(101) }, { exempt_roles: ["everyone"] }, { exempt_roles: Array(21).fill("role") },
        { exempt_channels: Array(51).fill("channel") }, { custom_message: "🟢".repeat(76) }
    ]) assert.ok(ruleProblem({ ...rule, ...patch }), JSON.stringify(patch));
    const mentions = { ...rule, keyword_filter: [], trigger_type: 5 };
    for (const count of [0, 51, 5.5, NaN]) assert.ok(ruleProblem({ ...mentions, mention_total_limit: count }));
    assert.equal(ruleProblem({ ...mentions, mention_total_limit: 50 }), undefined);
});

test("only a confirmed text write block becomes a private notice", async () => {
    const base = "/v1/communities/retro";
    const body = { error: "Unprocessable Entity", code: "automod", message: "Use different words." };
    for (const [method, path] of [
        ["POST", "/channels/general/messages"], ["PATCH", "/channels/general/messages/msg-1"],
        ["POST", "/forums/chat/threads"], ["POST", "/threads/thread-1/messages"]
    ]) assert.ok(autoModTextWrite(method, base + path));
    assert.equal(autoModTextWrite("PUT", base + "/automod"), false);
    assert.equal(parseAutoModBlock(503, body), undefined);
    assert.equal(parseAutoModBlock(422, { ...body, code: "other" }), undefined);
    assert.equal(parseAutoModBlock(422, { ...body, content: "refused" }), undefined);
    assert.match(parseAutoModBlock(422, { ...body, message: "bad\u202e" }).message, /AutoMod blocked/);

    let draft = { text: "refused", failedNonce: "old" };
    const update = change => { draft = typeof change === "function" ? change(draft) : change; };
    const calls = [];
    assert.equal(await deliverDraft(draft, update, async (value, nonce) => {
        calls.push([value.text, nonce]);
        unlessLimited(await reportLimit(Promise.reject(parseAutoModBlock(422, body))));
    }), false);
    assert.equal(draft.text, "refused");
    assert.equal(draft.autoModNotice, body.message);
    assert.equal(draft.failedNonce, undefined);
    draft = changeDraft(draft, "revised");
    await deliverDraft(draft, update, async (value, nonce) => { calls.push([value.text, nonce]); });
    assert.equal(draft.text, "");
    assert.deepEqual(calls.map(([text]) => text), ["refused", "revised"]);
    assert.notEqual(calls[0][1], calls[1][1]);
    draft = { text: "unconfirmed" };
    await deliverDraft(draft, update, async () => { throw new Error("Unexpected HTTP status 503"); });
    assert.equal(draft.text, "unconfirmed");
    assert.equal(draft.autoModNotice, undefined);
    assert.ok(draft.failedNonce);
});

test("the signed-in feature validates reads and writes and keeps permission denial local", async () => {
    let reply = { revision: 0, rules: [] };
    const calls = [];
    const autoMod = createAutoMod({
        base: "/v1/communities/retro", status: () => ({ state: "active" }), currentMember: () => true,
        stop: () => assert.fail("Access to a settings page cannot end the visit"),
        async send(request) { calls.push(request); if (reply instanceof Error) throw reply; return reply; }
    });
    assert.equal((await autoMod("member")).state, "loaded");
    reply = { revision: 0, rules: [rule] };
    assert.equal((await autoMod("member")).state, "indeterminate");
    const save = { revision: 0, rules: [rule], request_id: "save" };
    assert.equal((await autoMod("member", { ...save, rules: Array(2).fill(rule) })).state, "invalid");
    assert.equal(calls.length, 2);
    reply = { revision: 0, retry: true };
    assert.equal((await autoMod("member", save)).state, "indeterminate");
    reply = { revision: 1, retry: true };
    assert.equal((await autoMod("member", save)).state, "saved");
    assert.deepEqual(calls.at(-1).body, save);
    reply = new NonceConflict();
    assert.equal((await autoMod("member", save)).state, "conflict");
    reply = new ForbiddenResponse();
    assert.equal((await autoMod("member")).state, "denied");
});

test("a save retries the same draft, a conflict loads newer rules, and a refusal keeps the draft", async () => {
    const ui = createRuntime();
    const { AutoModPage } = ui.load("AutoModPage.tsx", "");
    const calls = [];
    let refreshed = 0, revision = 1;
    const session = { async autoMod(change) {
        if (!change) return { state: "loaded", revision, rules: [{ ...rule, name: revision === 1 ? rule.name : "Newer rule" }] };
        calls.push(change);
        if (calls.length === 1) return { state: "indeterminate" };
        if (calls.length === 2) {
            revision++;
            return { state: "conflict" };
        }
        return { state: "denied" };
    } };
    const props = { session, server: { channels: [] }, guard: { report() {}, release() {}, held: 0 }, onSaved: () => refreshed++ };
    ui.render(AutoModPage, props);
    await ui.settle();
    ui.all(({ type }) => type === "input")[0].props.onChange({ target: { value: "My draft" } });
    await ui.settle();
    assert.equal(calls.length, 0);
    async function submit() {
        ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
        await ui.settle();
    }
    await submit();
    assert.ok(ui.button("Retry save"));
    await submit();
    assert.deepEqual(calls[0], calls[1]);
    assert.match(ui.text(), /Newer rule/);
    assert.match(ui.text(), /My draft/);
    assert.equal(ui.button("Save changes").props.disabled, true);
    ui.button("Keep draft").props.onClick();
    await ui.settle();
    await submit();
    assert.equal(calls[2].revision, 2);
    assert.notEqual(calls[2].request_id, calls[1].request_id);
    assert.equal(refreshed, 1);
    assert.match(ui.text(), /My draft/);
});
