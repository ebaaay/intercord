import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { text } from "node:stream/consumers";

export const site = "https://login.example";
export const callback = "/oauth/discord/callback";
export const issuer = "https://discord.com";

export function browserReview(port) {
    // Send only to the test listener. Inspect redirects without following them.
    async function send(path, cookie, fields) {
        const headers = { host: new URL(site).host };
        if (cookie) headers.cookie = cookie;
        const body = fields && new URLSearchParams(fields).toString();
        if (fields) {
            headers.origin = site;
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = Buffer.byteLength(body);
        }
        const req = request({
            hostname: "127.0.0.1", port, path, headers, agent: false,
            method: fields ? "POST" : "GET", signal: AbortSignal.timeout(5000)
        });
        const pending = once(req, "response");
        req.end(body);
        const [res] = await pending;
        return { status: res.statusCode, headers: res.headers, body: await text(res) };
    }

    async function review(peer, code) {
        const page = await send("/pair", undefined, { handle: peer.handle });
        const cookie = page.headers["set-cookie"]?.[0].split(";")[0];
        const nonce = page.body.match(/name="nonce" value="([\w-]{43})"/)?.[1];
        assert.ok(page.status === 200 && cookie && nonce);
        const approval = await send("/consent", cookie, { nonce, action: "approve" });
        assert.ok(approval.status === 303 && approval.headers.location.startsWith(issuer + "/api/oauth2/authorize?"));
        const state = new URL(approval.headers.location).searchParams.get("state");
        const path = callback + "?" + new URLSearchParams({ state, iss: issuer, code });
        return {
            cookie,
            async finish(withCookie = cookie) {
                const result = await send(path, withCookie);
                if (result.status === 400) return "rejected";
                assert.ok(result.status === 303 && !result.body);
                assert.ok(["/complete", "/failed"].includes(result.headers.location));
                return result.headers.location;
            }
        };
    }

    return review;
}
