import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { communityId, nearMisses, requests } from "./membershipRequestCases.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { allowedMemberRequest, allowedRequest, memberRequests } = await import("../plugin/membershipRequests.ts");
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

test("every rule has an example request", () => {
    for (const [name, rules] of Object.entries(memberRequests)) {
        for (const [index, rule] of rules.entries()) {
            assert.ok(requests.some(([, method, path, body]) => rule.method === method && rule.allows(communityId, path, body)),
                name + " rule " + index);
        }
    }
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
