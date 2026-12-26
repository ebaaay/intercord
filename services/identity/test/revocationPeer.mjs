// Discord's token revocation endpoint for the test-only provider. It follows
// the documentation: form fields, `none` authentication with client_id in the
// body, and revoking either token ends the whole authorization.
import { text } from "node:stream/consumers";

export function revocationPeer(control, clientId) {
    const live = new Map();
    // Every token ever issued, and every well-formed revocation request.
    control.tokens = [];
    control.revocations = [];
    // Set `revoke` to a list of answers, one per request: "ok", "hold" or a status.
    control.revoke = [];
    control.live = () => new Set(live.values()).size;
    // Resolves when `count` requests have arrived.
    const watchers = new Set();
    control.revocationsReach = count => new Promise(resolve => {
        const look = () => {
            if (control.revocations.length < count) return;
            watchers.delete(look);
            resolve();
        };
        watchers.add(look);
        look();
    });

    // `issuing`, if set, delays the token response after Discord issued it.
    async function issue(grant) {
        const id = {};
        for (const token of [grant.access_token, grant.refresh_token]) {
            live.set(token, id);
            control.tokens.push(token);
        }
        await control.issuing?.();
    }

    async function handle(req, res, fail) {
        const { headers } = req;
        const fields = new URLSearchParams(await text(req));
        const token = fields.get("token"), hint = fields.get("token_type_hint");
        if (headers.authorization || headers["content-type"] !== "application/x-www-form-urlencoded" ||
            fields.size !== 3 || fields.get("client_id") !== clientId || !control.tokens.includes(token) ||
            !["access_token", "refresh_token"].includes(hint)) return fail();
        const answer = control.revoke.shift() ?? "ok";
        control.revocations.push({ token, hint, answer });
        for (const look of watchers) look();
        if (answer === "hold") return;
        if (answer === "ok") {
            const id = live.get(token);
            for (const [key, value] of live) if (value === id) live.delete(key);
        }
        res.writeHead(answer === "ok" ? 200 : answer, { "content-type": "application/json" });
        res.end("{}");
    }

    // Like Discord, refuse a profile read with a token that was revoked.
    const ended = token => control.tokens.includes(token) && !live.has(token);
    return { issue, handle, ended };
}
