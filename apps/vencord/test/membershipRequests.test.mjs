import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { communityId, nearMisses, refusedLivePaths, requests } from "./membershipRequestCases.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { allowedLivePath, allowedMemberRequest, allowedRequest, memberRequests } = await import("../plugin/membershipRequests.ts");
hooks.deregister();

const chatClient = ["chat", "attachments", "forum", "voice"];

test("each request is allowed by its own feature only, and by the chat client only for its features", () => {
    for (const [feature, method, path, body] of requests) {
        const label = method + " " + path;
        for (const [name, rules] of Object.entries(memberRequests)) {
            assert.equal(allowedRequest(rules, communityId, method, path, body), name === feature, name + ": " + label);
        }
        assert.equal(allowedMemberRequest(communityId, method, path, body), chatClient.includes(feature), label);
    }
});

const matches = (rule, [, method, path, body]) => rule.method === method && rule.allows(communityId, path, body);

test("every rule has an example, and every example matches exactly one rule of its feature", () => {
    for (const [name, rules] of Object.entries(memberRequests)) {
        for (const [index, rule] of rules.entries()) {
            assert.ok(requests.some(request => request[0] === name && matches(rule, request)),
                `${name} rule ${index} (${rule.method}) has no example. Add one to test/membershipRequestCases.mjs`);
        }
    }
    for (const request of requests) {
        const [feature, method, path] = request;
        assert.equal(memberRequests[feature].filter(rule => matches(rule, request)).length, 1,
            `${feature}: ${method} ${path} in test/membershipRequestCases.mjs must match one rule`);
    }
});

test("no feature can change a table, its own or another", () => {
    assert.ok(Object.isFrozen(memberRequests));
    for (const [name, rules] of Object.entries(memberRequests)) {
        assert.ok(Object.isFrozen(rules) && rules.every(Object.isFrozen), name + " must be built with requestTable()");
        assert.throws(() => rules.push({ method: "GET", allows: () => true }), TypeError);
        assert.throws(() => { rules[0].allows = () => true; }, TypeError);
    }
    assert.throws(() => { memberRequests.voice = memberRequests.ownership; }, TypeError);
});

test("a request that differs in one way is refused by its feature and by the chat client", () => {
    for (const request of requests) {
        const [feature, original, route] = request;
        for (const [label, id, method, path, body, allowed] of nearMisses(request)) {
            const message = original + " " + route + ": " + label;
            assert.equal(allowedRequest(memberRequests[feature], id, method, path, body), allowed, message);
            assert.equal(allowedMemberRequest(id, method, path, body), allowed && chatClient.includes(feature), message);
        }
    }
});

test("a live path must be the session's own catalog, with at most the resume cursor", () => {
    const live = "/v1/communities/retro/channels/live";
    for (const path of [live, live + "?epoch=boot-1&seq=0", live + "?epoch=" + "e".repeat(128) + "&seq=9007199254740991"]) {
        assert.equal(allowedLivePath(communityId, path), true, path);
    }
    for (const path of refusedLivePaths) assert.equal(allowedLivePath(communityId, path), false, String(path));
    assert.equal(allowedLivePath("other", live), false);
});
