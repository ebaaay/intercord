// What the tests of emoji, stickers and the banner share.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({ resolve: (name, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
export const { BadRequestResponse, ForbiddenResponse, FullResponse, NotFoundResponse, TooLargeResponse, UnauthorizedResponse, UnreadyResponse } = await import("../plugin/chat.ts");
export const { RateLimitedResponse, UntimedLimitResponse } = await import("../plugin/rateLimit.ts");
export const { encodeBody, requestJson } = await import("../plugin/hostTransport.ts");
export const { resolveCommunity } = await import("../plugin/discover.ts");
export const { readMemberDirectory } = await import("../plugin/memberDirectory.ts");
export const expressions = await import("../plugin/expressions.ts");
hooks.deregister();

export const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
export const alice = "m_" + "A".repeat(43), credential = "c".repeat(43), visit = "00000000-0000-4000-8000-000000000001";
export const guildId = "123456789012345678", guild = "/api/v10/guilds/" + guildId;

// The header of a PNG, which is all that the main process reads.
export function picture(width = 128, height = width, { size = 0, animated = false } = {}) {
    const chunk = (type, data) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...animated ? [chunk("acTL", Buffer.alloc(8))] : [],
        chunk("IDAT", Buffer.alloc(size)), chunk("IEND", Buffer.alloc(0))]);
}
export const fail = error => () => { throw error; };

export async function signedIn(reply) {
    const requests = [], limits = [], sender = new EventEmitter();
    const membership = createDesktopMembership({
        anonymous: { discover: async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } }) },
        connect: () => assert.fail("Unexpected anonymous request"), configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: alice, proof: "proof", format: "icp2" }),
        async request(target, { signal: _signal, ...request }) {
            assert.equal(target, origin, "nothing may go to another host");
            if (request.path === base + "/membership/resume") return { metadata: { origin, community_id: id, member_id: alice, remaining_ms: 60_000 }, credential };
            assert.equal(request.credential, credential);
            requests.push([request.method, request.path, request.body, !!request.upload]);
            limits.push(request.limit);
            return reply(request);
        }
    });
    await membership.observe({ sender }, visit, "101", "intercord.test/retro");
    membership.action(sender, visit, "resume", origin, id);
    while (membership.status(sender, visit).state === "pending") await setImmediate();
    return {
        requests, limits, state: () => membership.status(sender, visit).state,
        act: action => membership.expressions(sender, visit, { guildId, ...action }),
        picture: name => membership.expressionPicture(sender, visit, name)
    };
}

export function answering(t, statusCode, headers, body) {
    t.mock.method(https, "request", (_options, reply) => Object.assign(new EventEmitter(), {
        end() { reply(Object.assign(Readable.from([body]), { statusCode, headers })); }
    }));
}
export const send = (method, path, member = true) => requestJson({ method, path }, AbortSignal.timeout(5000), 524_288, undefined, credential, member);
