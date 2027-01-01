import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import { isDeepStrictEqual } from "node:util";

import { makeOffer, makeProof } from "./identityWireFixture.mjs";

const address = "intercord.test/retro", domain = "intercord.test", origin = "https://intercord.test";
const id = "retro", name = "Retro Games", base = "/v1/communities/" + id;
const route = {
    gateway: { ca: rootCertificates[0], port: 8443 },
    issuer: { ca: rootCertificates[1], port: 9443 }
};
const hooks = registerHooks({
    resolve(specifier, context, next) {
        if (!context.parentURL) return next(specifier, context);
        if (specifier === "./identityLab" && context.parentURL.endsWith("?private")) {
            const lab = new URL("../lab/labRoute.ts", import.meta.url).href;
            return next("data:text/javascript," + encodeURIComponent("import { createLab } from " + JSON.stringify(lab) +
                "; export const identityLab = createLab(globalThis.testIdentityLab);"));
        }
        const plugin = context.parentURL.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ||
            context.parentURL.includes("/vencord/lab/") && specifier.startsWith("../plugin/");
        return next(plugin ? specifier + ".ts" : specifier, context);
    }
});
let ordinary, native;
try {
    ordinary = await import("../plugin/native.ts");
    globalThis.testIdentityLab = route;
    native = await import("../plugin/native.ts?private");
} finally {
    delete globalThis.testIdentityLab;
    hooks.deregister();
}

const key = n => Buffer.alloc(32, n).toString("base64url");
const alice = "m_" + key(1), bob = "m_" + key(2), carol = "m_" + key(3);
const aliceVisit = "00000000-0000-4000-8000-000000000001";
const bobVisit = "00000000-0000-4000-8000-000000000002";
const carolVisit = "00000000-0000-4000-8000-000000000003";
const first = { state: "ready", domain, origin, id, name, direct: true, aliases: [address, domain] };

function fixture(t, options = {}) {
    const requests = [], identities = options.identities ?? [alice, bob, alice, bob], messages = [], members = new Set();
    const attempts = new Map(), proofs = new Map(), offers = new Map(), sessions = new Map(), renewals = new Map(), consents = new Map();
    const timeouts = new Map(), timeoutReceipts = new Map(), kickReceipts = new Map(), moderators = new Set(options.moderators ?? []), admins = new Set(options.admins ?? []);
    const forumEnabled = options.forum === true || typeof options.forum === "object" && options.forum !== null;
    const forumThreads = new Map(), forumNonces = new Map();
    const forumEpoch = Date.UTC(2026, 11, 1, 12, 0, 0);
    const forumTime = sequence => new Date(forumEpoch + sequence * 1000).toISOString();
    let forumNextThread = 2, forumNextMessage = 2;
    if (forumEnabled) {
        const starter = { id: "fmsg-1", authorId: alice, content: "Welcome to the forum.", createdAt: forumTime(1) };
        const thread = {
            id: "thread-1", channelId: "help", title: "Welcome", authorId: alice, tags: ["bug"],
            starterId: starter.id, pinned: false, locked: false, archived: false, visibility: "public",
            createdAt: starter.createdAt, activityAt: starter.createdAt
        };
        forumThreads.set(thread.id, { thread, messages: [starter] });
    }
    let ownershipOwner = options.owner, ownershipRevision = options.ownershipRevision ?? 0, clock = options.clock ?? Date.now();
    const memberGenerations = new Map();
    const generation = member => memberGenerations.get(member) ?? 1;
    const activeTimeout = member => {
        const row = timeouts.get(member);
        return !!row && row.generation === generation(member) && clock < row.until;
    };
    const canModerate = member => member === ownershipOwner || moderators.has(member) || admins.has(member);
    function revokeSessions(member) {
        for (const [token, owner] of sessions) if (owner === member) sessions.delete(token);
    }
    const metadata = { id, name, branding: { version: 1, description: "A community for classic games, hardware and high scores." }, membership: { version: 1, direct: true },
        ...options.historyPagination !== undefined && { historyPagination: options.historyPagination === true ? { version: 1 } : options.historyPagination },
        ...options.memberMessages && { memberMessageActions: { version: 1 } },
        ...options.memberPins && { memberPins: { version: 1 } },
        ...options.memberPolls && { memberPolls: { version: 1 } },
        ...options.memberMentions && { memberMentions: { version: 1 }, memberDirectory: { version: 1 } },
        ...options.threads && { privateThreads: { version: 1 }, privateThreadNotices: { version: 1 }, forumPagination: { version: 1 }, memberDirectory: { version: 1 } },
        ...options.memberReactions && { memberMessageReactions: { version: 1 } },
        ...options.messageAttachments && { messageAttachments: { version: 1 } },
        ...options.forumPage && { forumPagination: { version: 1 } } };
    const discovery = { version: 1, default: "retro", communities: { retro: id }, origin };
    const error = (status = 403) => [status, { error: "redacted" }];
    let counter = 16, settingsRevision = 0;
    route.pair = async (handle, signal) => {
        const attempt = [...attempts.values()].find(({ pairing }) => pairing === handle);
        assert.ok(attempt);
        await options.pair?.(signal);
        attempt.member = identities.shift();
    };

    function issuer(path, body) {
        if (path === "/v1/native/attempts") {
            assert.deepEqual(body, { origin, community_id: id, challenge: body.challenge, intent: "join" });
            const requestId = key(++counter), pairing = key(++counter);
            attempts.set(requestId, { pairing, challenge: body.challenge });
            return [200, { request_id: requestId, pairing_handle: pairing, ...options.begin }];
        }
        const attempt = attempts.get(body.request_id);
        assert.ok(attempt);
        assert.deepEqual(Object.keys(body).sort(), ["request_id", "verifier"]);
        assert.equal(createHash("sha256").update(body.verifier).digest("base64url"), attempt.challenge);
        if (path === "/v1/native/cancel") {
            attempts.delete(body.request_id);
            return [200, { state: "cancelled" }];
        }
        assert.equal(path, "/v1/native/redeem");
        if (!attempt.member) return [200, { state: "pending" }];
        attempts.delete(body.request_id);
        const issued = Date.now() - 1000;
        const generated = makeProof({
            member: attempt.member,
            format: options.proofFormat ?? "icp2",
            discordId: options.discordId,
            jti: key(++counter), issued, expires: issued + 60_000
        });
        const proof = options.proof ? options.proof(generated) : generated.proof;
        proofs.set(proof, { ...generated, member: attempt.member });
        return [200, { origin, community_id: id, member_id: attempt.member, proof, ...options.issuer }];
    }

    function grant(member) {
        const credential = key(++counter);
        sessions.set("Bearer " + credential, member);
        return [200, { metadata: { origin, community_id: id, member_id: member, remaining_ms: 60000, ...options.grant }, credential }];
    }

    function host(path, method, body, authorization) {
        if (path === "/.well-known/communities" || path === base) {
            assert.equal(authorization, undefined);
            assert.equal(method, "GET");
            return [200, path === base ? metadata : discovery];
        }
        if (path === base + "/membership/resume") {
            assert.equal(authorization, undefined);
            assert.deepEqual(Object.keys(body), ["proof"]);
            const proof = proofs.get(body.proof);
            if (!proof) return error();
            proofs.delete(body.proof);
            const member = proof.member;
            if (activeTimeout(member)) return error(401);
            if (members.has(member)) return grant(member);
            const generated = makeOffer({
                member, format: proof.format, discordId: proof.discordId,
                jti: proof.jti, issued: proof.issued, expires: proof.expires, revision: 0
            });
            const admission = options.admission ? options.admission(generated) : generated.offer;
            offers.set(admission, member);
            return [200, { state: "inactive", member_id: member, admission, revision: 0, remaining_ms: 60000, ...options.offer }];
        }
        if (path === base + "/membership/join") {
            assert.equal(authorization, undefined);
            assert.equal(method, "POST");
            const expected = { admission: body.admission, revision: 0 };
            if (!metadata.membership.direct) expected.invite = body.invite;
            if (options.joinStatus) return error(options.joinStatus);
            assert.deepEqual(body, expected);
            const member = offers.get(body.admission);
            if (!member) return error();
            offers.delete(body.admission);
            if (!metadata.membership.direct && (!options.invite || body.invite !== options.invite)) return error();
            members.add(member);
            memberGenerations.set(member, (memberGenerations.get(member) ?? 0) + 1);
            return grant(member);
        }
        // The host learns only the digest of the next bearer. Its first use replaces the old one.
        const digest = authorization && createHash("sha256").update(authorization.slice(7)).digest("hex");
        const renewed = renewals.get(digest);
        if (renewed) {
            renewals.delete(digest);
            sessions.set(authorization, sessions.get(renewed));
            sessions.delete(renewed);
        }
        const member = sessions.get(authorization);
        if (!member) return error(401);
        if (path === base + "/membership/session/renew") {
            assert.equal(method, "POST");
            assert.deepEqual(Object.keys(body), ["next"]);
            renewals.set(body.next, authorization);
            return [200, { metadata: { origin, community_id: id, member_id: member, remaining_ms: 60000, ...options.grant } }];
        }
        if (path === base + "/membership/session") {
            if (options.revokeFailure) return error(503);
            assert.equal(method, "DELETE");
            sessions.delete(authorization);
            return [204];
        }
        // Another worker may still hold a session grant. Every authorized
        // operation rechecks the durable timeout, so a stale grant is denied.
        if (activeTimeout(member)) return error(401);
        if (path === base + "/membership") {
            if (options.leaveStatus) return error(options.leaveStatus);
            assert.equal(method, "DELETE");
            assert.equal(body, undefined);
            for (const [token, owner] of sessions) if (owner === member) sessions.delete(token);
            members.delete(member);
            memberGenerations.set(member, (memberGenerations.get(member) ?? 0) + 1);
            return [204];
        }
        if (path === base + "/voice/grant") {
            assert.equal(method, "POST");
            return [200, options.voiceGrant];
        }
        if (path === base + "/voice/lease") {
            assert.equal(method, "DELETE");
            return [204];
        }
        if (path === base + "/ownership") {
            assert.equal(method, "GET");
            if (options.ownershipStatus) return error(options.ownershipStatus);
            if (!ownershipOwner && members.size) ownershipOwner = [...members][0];
            const targets = ownershipOwner === member
                ? options.ownershipTargets ?? [...members].filter(id => id !== ownershipOwner).map(id => ({ member: id, generation: memberGenerations.get(id) ?? 1 }))
                : [];
            return [200, options.ownershipState ?? { owner: ownershipOwner, revision: ownershipRevision, targets }];
        }
        if (path.startsWith(base + "/channel-settings/")) return error(404);
        if (path === base + "/settings") {
            const { name, branding, membership } = metadata;
            const now = { name, description: branding.description ?? null, direct: membership.direct };
            if (method === "GET") return [200, { revision: settingsRevision, ...now }];
            assert.equal(method, "PUT");
            assert.deepEqual(Object.keys(body), ["revision", "from", "name", "description", "direct", "request_id"]);
            if (body.revision !== settingsRevision || !isDeepStrictEqual(body.from, now)) return error(409);
            metadata.name = body.name;
            metadata.branding = { version: 1, ...body.description !== null && { description: body.description } };
            metadata.membership = { version: 1, direct: body.direct };
            return [200, { revision: ++settingsRevision, retry: false }];
        }
        if (path === base + "/ownership/consent") {
            assert.equal(method, "POST");
            assert.deepEqual(Object.keys(body), ["revision"]);
            if (options.consentStatus) return error(options.consentStatus);
            if (member === ownershipOwner || !members.has(member)) return error(403);
            options.beforeConsent?.();
            if (options.advanceBeforeConsent) ownershipRevision += options.advanceBeforeConsent;
            if (body.revision !== ownershipRevision) return error(409);
            const generation = memberGenerations.get(member) ?? 1;
            if (options.consentResponse) return [200, options.consentResponse];
            consents.set(member, { targetGeneration: generation, revision: body.revision });
            return [200, { member_id: member, target_generation: generation, revision: body.revision }];
        }
        if (path === base + "/ownership/transfer") {
            assert.equal(method, "POST");
            if (!ownershipOwner && members.size) ownershipOwner = [...members][0];
            if (ownershipOwner !== member) return error(403);
            assert.deepEqual(Object.keys(body).sort(), ["revision", "target", "target_generation"]);
            if (options.transferStatus) return error(options.transferStatus);
            options.beforeTransfer?.();
            const consent = consents.get(body.target);
            if (!members.has(body.target) || body.target === ownershipOwner || body.revision !== ownershipRevision ||
                body.target_generation !== (memberGenerations.get(body.target) ?? 1) ||
                consent?.revision !== body.revision || consent?.targetGeneration !== body.target_generation) return error(403);
            if (options.ownershipResponse) return [200, options.ownershipResponse];
            consents.delete(body.target);
            ownershipOwner = body.target;
            ownershipRevision += 1;
            return [200, { member_id: body.target, revision: ownershipRevision, retry: false }];
        }
        if (path === base + "/moderation/timeouts") {
            if (!ownershipOwner && members.size) ownershipOwner = [...members][0];
            if (method === "GET") {
                if (options.timeoutObservationStatus) return error(options.timeoutObservationStatus);
                if (!canModerate(member)) return error(403);
                if (options.timeoutState !== undefined) return [200, options.timeoutState];
                const activeMembers = [...members]
                    .map(memberId => ({ member: memberId, generation: generation(memberId) }))
                    .sort((left, right) => left.member < right.member ? -1 : left.member > right.member ? 1 : 0);
                const activeTimeouts = [...timeouts.values()]
                    .filter(row => members.has(row.member) && row.generation === generation(row.member) && clock < row.until)
                    .map(row => ({ member: row.member, generation: row.generation, until: row.until, revision: row.revision }))
                    .sort((left, right) => left.member < right.member ? -1 : left.member > right.member ? 1 : 0);
                return [200, { members: activeMembers, timeouts: activeTimeouts }];
            }
            assert.equal(method, "POST");
            assert.deepEqual(Object.keys(body).filter(key => key !== "reason").sort(), ["duration_seconds", "request_id", "target", "target_generation"]);
            if (options.timeoutStatus) return error(options.timeoutStatus);
            if (!canModerate(member)) return error(403);
            const target = body.target;
            if (target === member || target === ownershipOwner) return error(403);
            const actorGeneration = generation(member), targetGeneration = generation(target);
            const receipt = timeoutReceipts.get(body.request_id);
            if (receipt) {
                if (receipt.actor !== member || receipt.actorGeneration !== actorGeneration ||
                    receipt.target !== target || receipt.targetGeneration !== body.target_generation ||
                    receipt.durationSeconds !== body.duration_seconds) return error(409);
                if (clock < receipt.until) revokeSessions(target);
                const response = {
                    member_id: target, target_generation: receipt.targetGeneration, until: receipt.until,
                    revision: receipt.revision, retry: true
                };
                return [200, "timeoutResponse" in options ? options.timeoutResponse : response];
            }
            if (!members.has(target) && !memberGenerations.has(target)) return error(403);
            if (!members.has(target) || targetGeneration !== body.target_generation) return error(409);
            const previous = timeouts.get(target);
            const revision = previous && previous.generation === targetGeneration ? previous.revision + 1 : 0;
            const until = clock + body.duration_seconds * 1000;
            const row = { member: target, generation: targetGeneration, until, revision, requestId: body.request_id };
            timeouts.set(target, row);
            timeoutReceipts.set(body.request_id, {
                actor: member, actorGeneration, target, targetGeneration,
                durationSeconds: body.duration_seconds, until, revision, requestId: body.request_id
            });
            revokeSessions(target);
            const response = { member_id: target, target_generation: targetGeneration, until, revision, retry: false };
            return [200, "timeoutResponse" in options ? options.timeoutResponse : response];
        }
        if (path === base + "/invites" || path === base + "/invites/revoke") return options.invites({ path, method, body });
        if (path === base + "/moderation/kicks") {
            assert.equal(method, "POST");
            assert.deepEqual(Object.keys(body).filter(key => key !== "reason").sort(), ["request_id", "target", "target_generation"]);
            if (options.kickStatus) return error(options.kickStatus);
            const target = body.target, staff = moderators.has(target) || admins.has(target);
            if (!canModerate(member) || target === member) return error(403);
            const receipt = kickReceipts.get(body.request_id);
            if (receipt && (receipt.actor !== member || receipt.target !== target ||
                receipt.targetGeneration !== body.target_generation)) return error(409);
            if (!receipt) {
                if (target === ownershipOwner || member !== ownershipOwner && staff) return error(403);
                if (!members.has(target) || generation(target) !== body.target_generation) return error(409);
                members.delete(target);
                memberGenerations.set(target, body.target_generation + 1);
                revokeSessions(target);
                kickReceipts.set(body.request_id, { actor: member, target, targetGeneration: body.target_generation });
            }
            const response = {
                member_id: target, target_generation: body.target_generation,
                revision: body.target_generation + 1, retry: !!receipt
            };
            return [200, "kickResponse" in options ? options.kickResponse : response];
        }
        if (options.directory && path.startsWith(base + "/directory")) return options.directory({ path, member });
        if (options.threads && /^\/v1\/communities\/retro\/(?:forums\/general\/)?threads/.test(path)) return options.threads({ path: path.slice(base.length), method, body });
        if (path === base + "/channels") {
            const channels = [{ id: "general", name: "general", category: "Text channels", topic: "", type: "text" }];
            if (options.attachment || options.memberMessages) channels[0].canSend = true;
            if ("canAttach" in options) channels[0].canAttach = options.canAttach;
            if (forumEnabled) channels.push({
                id: "help", name: "Help", category: "Text channels", topic: "Questions", type: "forum",
                forum: {
                    guidelines: "Read before posting.",
                    tags: [
                        { id: "bug", name: "Bug", required: false, restricted: false },
                        { id: "help", name: "Help", required: false, restricted: false }
                    ]
                },
                canPost: options.forum?.canPost ?? true,
                canModerate: options.forum?.canModerate ?? false
            });
            return [200, {
                channels,
                members: [...members].map(id => ({ id, name: "Member " + id.slice(2, 10), role: "Members", color: "#C0C5CE", ...options.member }))
            }];
        }
        if (options.attachment && (path === base + "/attachments" || path.startsWith(base + "/attachments/"))) {
            return options.attachment({ path, method, body });
        }
        const refused = (method === "POST" || forumEnabled && /\/(?:forums|threads)\//.test(path)) && options.refuse?.();
        if (refused) return refused;
        if (forumEnabled) {
            const listPath = /^\/v1\/communities\/retro\/forums\/help\/threads(?:\?([^#]*))?$/.exec(path);
            if (listPath && method === "GET") {
                const query = new URLSearchParams(listPath[1] ?? "");
                const archivedValue = query.get("archived");
                if (archivedValue !== null && archivedValue !== "true" && archivedValue !== "false") return error(400);
                const archived = archivedValue === "true";
                const visibilityValue = query.get("visibility");
                if (visibilityValue !== null && visibilityValue !== "public" && visibilityValue !== "private") return error(400);
                const visibility = visibilityValue ?? "public";
                const tag = query.get("tag");
                const sort = query.get("sort");
                let entries = [...forumThreads.values()].filter(entry =>
                    entry.thread.archived === archived && entry.thread.visibility === visibility &&
                    (visibility !== "private" || canModerate(member) || entry.thread.authorId === member) &&
                    (tag === null || entry.thread.tags.includes(tag)));
                entries.sort((left, right) => {
                    if (left.thread.pinned !== right.thread.pinned) return left.thread.pinned ? -1 : 1;
                    if (sort === "created") return left.thread.createdAt < right.thread.createdAt ? 1 : -1;
                    return left.thread.activityAt < right.thread.activityAt ? 1 : -1;
                });
                const limit = query.get("limit");
                if (limit !== null) entries = entries.slice(0, Number(limit));
                return [200, {
                    threads: entries.map(entry => ({ thread: entry.thread, starter: entry.messages[0] })),
                    nextCursor: null
                }];
            }
            const pagePath = /^\/v1\/communities\/retro\/threads\/thread-1\?(.*)$/.exec(path);
            if (pagePath && method === "GET") return options.forumPage(pagePath[1]);
            const detailPath = /^\/v1\/communities\/retro\/threads\/(thread-[1-9][0-9]{0,18})$/.exec(path);
            if (detailPath && method === "GET") {
                const entry = forumThreads.get(detailPath[1]);
                if (!entry) return error(404);
                if (entry.thread.visibility === "private" && entry.thread.authorId !== member && !canModerate(member)) {
                    return error(404);
                }
                return [200, { thread: entry.thread, messages: entry.messages }];
            }
            if (path === base + "/forums/help/threads" && method === "POST") {
                if (options.forum.postStatus) return error(options.forum.postStatus);
                const bodyKeys = Object.keys(body);
                assert.ok(bodyKeys.every(key => ["content", "nonce", "tags", "title", "visibility"].includes(key)));
                assert.ok(["content", "nonce", "tags", "title"].every(key => bodyKeys.includes(key)));
                if ("visibility" in body) assert.ok(body.visibility === "public" || body.visibility === "private");
                const visibility = body.visibility ?? "public";
                const key = "post:" + member + ":" + body.nonce;
                const existing = forumNonces.get(key);
                if (existing) return existing.body === JSON.stringify(body) ? [200, existing.response] : error(409);
                const starter = { id: "fmsg-" + forumNextMessage, authorId: member, content: body.content, createdAt: forumTime(forumNextMessage) };
                const thread = {
                    id: "thread-" + forumNextThread, channelId: "help", title: body.title, authorId: member, tags: [...body.tags],
                    starterId: starter.id, pinned: false, locked: false, archived: false, visibility,
                    createdAt: starter.createdAt, activityAt: starter.createdAt
                };
                forumNextThread += 1;
                forumNextMessage += 1;
                forumThreads.set(thread.id, { thread, messages: [starter] });
                const response = { thread, starter };
                forumNonces.set(key, { body: JSON.stringify(body), response });
                return [200, response];
            }
            const replyPath = /^\/v1\/communities\/retro\/threads\/(thread-[1-9][0-9]{0,18})\/messages$/.exec(path);
            if (replyPath && method === "POST") {
                assert.deepEqual(Object.keys(body).sort(), ["content", "nonce"]);
                const entry = forumThreads.get(replyPath[1]);
                if (!entry) return error(404);
                if (entry.thread.visibility === "private" && entry.thread.authorId !== member && !canModerate(member)) {
                    return error(404);
                }
                if (entry.thread.locked || entry.thread.archived) return error(403);
                const key = "reply:" + replyPath[1] + ":" + member + ":" + body.nonce;
                const existing = forumNonces.get(key);
                if (existing) return existing.body === JSON.stringify(body) ? [200, existing.response] : error(409);
                const message = { id: "fmsg-" + forumNextMessage, authorId: member, content: body.content, createdAt: forumTime(forumNextMessage) };
                forumNextMessage += 1;
                entry.messages.push(message);
                entry.thread.activityAt = message.createdAt;
                const response = { thread: entry.thread, message };
                forumNonces.set(key, { body: JSON.stringify(body), response });
                return [200, response];
            }
            const updatePath = /^\/v1\/communities\/retro\/threads\/(thread-[1-9][0-9]{0,18})$/.exec(path);
            if (updatePath && method === "PATCH") {
                const keys = Object.keys(body);
                assert.ok(keys.every(key => ["archived", "locked", "nonce", "pinned"].includes(key)));
                assert.ok(keys.some(key => ["archived", "locked", "pinned"].includes(key)));
                const entry = forumThreads.get(updatePath[1]);
                if (!entry) return error(404);
                if (entry.thread.visibility === "private" && entry.thread.authorId !== member && !canModerate(member)) {
                    return error(404);
                }
                if (!canModerate(member)) return error(403);
                const key = "update:" + updatePath[1] + ":" + member + ":" + body.nonce;
                const existing = forumNonces.get(key);
                if (existing) return existing.body === JSON.stringify(body) ? [200, existing.response] : error(409);
                for (const field of ["pinned", "locked", "archived"]) {
                    if (field in body) {
                        assert.equal(typeof body[field], "boolean");
                        entry.thread[field] = body[field];
                    }
                }
                const response = { thread: entry.thread };
                forumNonces.set(key, { body: JSON.stringify(body), response });
                return [200, response];
            }
        }
        if (options.memberPins && path.startsWith(base + "/channels/general/pins")) {
            return options.memberPins({ path, method, body });
        }
        if (options.memberPolls && path.startsWith(base + "/channels/general/polls")) {
            return options.memberPolls({ path: path.slice((base + "/channels/general/polls").length), method, body });
        }
        if (options.memberMessages && path.startsWith(base + "/channels/general/messages")) {
            return options.memberMessages({ path: path.slice((base + "/channels/general/messages").length), method, body, member });
        }
        const historyPath = /^\/v1\/channels\/general\/messages(?:\?([^#]*))?$/.exec(path);
        if (options.messageAttachments && historyPath && method === "POST") return options.messageAttachments(body, member);
        if (options.historyPagination === true && historyPath && method === "GET") {
            if (options.historyStatus) return error(options.historyStatus);
            if (!options.historyPage) return error(400);
            const reply = options.historyPage(historyPath[1]);
            return Array.isArray(reply) ? reply : [200, reply];
        }
        assert.equal(path, "/v1/channels/general/messages");
        if (method === "GET") return [200, messages];
        assert.equal(method, "POST");
        if (options.messageStatus) return error(options.messageStatus);
        assert.deepEqual(Object.keys(body).sort(), ["content", "nonce"]);
        const message = { id: "m-" + (messages.length + 1), content: body.content, authorId: member, createdAt: "2026-12-01T12:00:00Z" };
        messages.push(message);
        return [200, { ...message, ...options.ack }];
    }

    t.mock.method(https, "request", (request, respond) => {
        const stream = new EventEmitter(), pieces = [];
        request.signal?.addEventListener("abort", () => { if (stream.listenerCount("error")) stream.emit("error", new Error("aborted")); });
        stream.write = (piece, done) => { pieces.push(piece); setImmediate(done); };
        stream.end = (raw = pieces.length ? Buffer.concat(pieces).toString() : undefined) => {
            const { hostname, servername, port, ca, headers, path, method } = request;
            const body = raw ? JSON.parse(raw) : undefined;
            requests.push({ path, method, body, auth: headers.Authorization });
            const login = servername === "id.intercord.test";
            const expected = login ? route.issuer : route.gateway;
            if (options.ordinary) {
                assert.equal(hostname, domain);
                assert.equal(typeof request.lookup, "function");
                assert.equal(port, 443);
                assert.equal(ca, undefined);
                assert.equal(servername, undefined);
                assert.equal(headers.Authorization, undefined);
            } else {
                assert.equal(hostname, "127.0.0.1");
                assert.equal(servername, login ? "id.intercord.test" : domain);
                assert.equal(headers.Host, servername);
                assert.equal(port, expected.port);
                assert.equal(ca, expected.ca);
            }
            assert.equal(request.rejectUnauthorized, true);
            assert.equal(request.agent, false);
            assert.equal(headers.Cookie, undefined);
            assert.equal(headers.Origin, undefined);
            if (raw) assert.equal(headers["Content-Type"], "application/json");
            if (login) assert.equal(headers.Authorization, undefined);
            const [status, doc] = login ? issuer(path, body) : host(path, method, body, headers.Authorization);
            const response = Readable.from(doc === undefined ? [] : [Buffer.isBuffer(doc) ? doc : Buffer.from(JSON.stringify(doc))]);
            response.headers = { "content-type": "application/json" };
            response.statusCode = status;
            if (options.delay === path && (options.delayMethod === undefined || options.delayMethod === method)) {
                options.release = () => respond(response);
            }
            else respond(response);
        };
        return stream;
    });
    return {
        requests, metadata, discovery, members, sessions, messages, attempts, consents,
        advanceOwnership(value = 1) { ownershipRevision += value; },
        advanceClock(milliseconds) { clock += milliseconds; },
        advanceGeneration(member) { memberGenerations.set(member, generation(member) + 1); revokeSessions(member); },
        timeouts, timeoutReceipts, kickReceipts,
        get ownershipOwner() { return ownershipOwner; }, get ownershipRevision() { return ownershipRevision; }
    };
}

const historyCursor = sequence => {
    const payload = Buffer.alloc(8);
    payload.writeBigInt64BE(BigInt(sequence));
    return "mhc1." + payload.toString("base64url") + "." + Buffer.alloc(32, 1).toString("base64url");
};

export { native, ordinary, address, alice, bob, carol, aliceVisit, bobVisit, carolVisit, origin, id, name, domain, first, base, fixture, historyCursor };
