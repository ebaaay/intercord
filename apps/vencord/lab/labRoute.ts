// The member route of the separately staged test build, on loopback only. It is
// not part of the plugin: only tools/stage-membership-lab.mjs copies it into a
// test checkout. An ordinary build does not contain this code.
import { X509Certificate } from "node:crypto";

import type { Connection } from "../plugin/chat";
import { identify } from "../plugin/desktopIdentity";
import { encodeBody, memberSocket, publicLookup, requestJson, TIMEOUT_MS } from "../plugin/hostTransport";
import type { IdentityLab } from "../plugin/identityLab";
import { readCommunityIcon } from "../plugin/nativeCommunityIcon";
import { ENDS_VOICE_MS, type MemberRequest, voiceHeader } from "../plugin/membershipFeature";
import type { MemberRoute } from "../plugin/memberRoute";
import { voiceSocket } from "../plugin/voiceTransport";

const LAB_HOST = "intercord.test";
const LAB_LOGIN = "id.intercord.test";

export interface TestRoute {
    ca: string;
    port: number;
    network?: "isolated-compose";
}

export interface TestPins {
    gateway: TestRoute;
    issuer: TestRoute;
    pair: (handle: string, signal: AbortSignal) => Promise<void>;
}

function checkPins(route: TestRoute) {
    if (!Number.isInteger(route.port) || route.port < 1 || route.port > 65535 || !new X509Certificate(route.ca).ca) {
        throw new Error("Invalid isolated route");
    }
}

function address(route: TestRoute, host: string) {
    return route.network === "isolated-compose" && host === LAB_HOST && route.port === 443 ? LAB_HOST : "127.0.0.1";
}

// Use no ambient CA, cookies, DNS overrides, proxy, global agent, guest token
// or redirects.
function privateRequest(route: TestRoute, host: string, request: MemberRequest) {
    checkPins(route);
    const { path, method, credential, limit = 16 * 1024 } = request;
    const body = encodeBody(request);
    const signal = AbortSignal.any([request.signal, request.upload?.signal ?? AbortSignal.timeout(request.endsVoice ? ENDS_VOICE_MS : TIMEOUT_MS)]);
    signal.throwIfAborted();
    return requestJson({
        path, method, hostname: address(route, host), port: route.port, servername: host, ca: route.ca,
        agent: false, rejectUnauthorized: true, signal,
        headers: {
            Host: host, Accept: "application/json",
            ...credential && { Authorization: `Bearer ${credential}` },
            ...request.profile !== undefined && { "Intercord-Profile": request.profile },
            ...voiceHeader(request),
            ...body && { "Content-Type": body.type, "Content-Length": Buffer.byteLength(body.content) }
        }
    }, signal, limit, body?.content, credential, true, request.upload?.moved);
}

function connection({ gateway }: TestPins, signal: AbortSignal): Connection {
    return {
        canSend: false,
        icon(hostname, path, hash) {
            if (hostname !== LAB_HOST) throw new Error("Unexpected icon origin");
            checkPins(gateway);
            return readCommunityIcon({
                hostname: address(gateway, LAB_HOST), port: gateway.port, path, servername: LAB_HOST,
                ca: gateway.ca, signal, agent: false, headers: { Host: LAB_HOST }
            }, hash);
        },
        request(hostname, path, maxBytes, write) {
            if (hostname !== LAB_HOST || write) throw new Error("Invalid member discovery");
            return privateRequest(gateway, LAB_HOST, { method: "GET", path, signal, limit: maxBytes });
        }
    };
}

function createRoute(lab: TestPins): MemberRoute {
    const origin = "https://" + LAB_HOST;
    return {
        configured: domain => domain === LAB_HOST,
        trusts: (_origin, named) => named === undefined || named === "https://" + LAB_LOGIN,
        async identify(target, signal) {
            if (target.origin !== origin) throw new Error("No issuer");
            const { issuer, pair } = lab;
            return identify(target, (path, body, signal, profile) =>
                privateRequest(issuer, LAB_LOGIN, { path, body, method: "POST", signal, profile }), pair, signal);
        },
        async request(target, options) {
            if (target !== origin) throw new Error("No member route");
            return privateRequest(lab.gateway, LAB_HOST, options);
        },
        watch(target, path, credential, signal, handlers) {
            if (target !== origin) throw new Error("Invalid isolated member route");
            const { gateway } = lab;
            checkPins(gateway);
            return memberSocket(`wss://${address(gateway, LAB_HOST)}:${gateway.port}${path}`, {
                ca: gateway.ca, servername: LAB_HOST,
                headers: { Authorization: `Bearer ${credential}`, Host: LAB_HOST }
            }, signal, handlers);
        },
        voice(target, path, credential, signal, handlers) {
            if (target !== origin) throw new Error("Invalid isolated member route");
            const { gateway } = lab;
            checkPins(gateway);
            return voiceSocket(`wss://${address(gateway, LAB_HOST)}:${gateway.port}${path}`, {
                ca: gateway.ca, servername: LAB_HOST,
                headers: { Authorization: `Bearer ${credential}`, Host: LAB_HOST }
            }, signal, handlers);
        },
        turnLookup: publicLookup
    };
}

export function createLab(pins: TestPins): IdentityLab {
    return { domain: LAB_HOST, route: createRoute(pins), connection: signal => connection(pins, signal) };
}
