// Run only under units.sh. A stand-in for discord.com on this machine and one
// person who signs in to the installed service through it.
//   node people.mjs SOCKET [DELAY]   sign in; Discord answers the revocation
//                                    after DELAY milliseconds, or never
// Prints one word for each thing that happened.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { browser, callback, discord, enterCode, pairingCode, random } from "../../../services/identity/test/productPeer.mjs";

const [socketPath, wait] = process.argv.slice(2);
const say = word => process.stdout.write(word + "\n");
const answers = {
    "/api/oauth2/token": { access_token: "unit-test-access", refresh_token: "unit-test-refresh", token_type: "Bearer", expires_in: 300, scope: "identify" },
    "/api/v10/users/@me": { id: "810000000000000001", username: "alice" }
};
const peer = createServer(async (req, res) => {
    if (req.url.startsWith("/problem/")) say("problem:" + decodeURIComponent(req.url.slice(9)));
    if (req.url === "/api/oauth2/token/revoke") {
        say("revoking");
        res.once("close", () => say(res.writableFinished ? "revoked" : "cut"));
        if (wait === "never") return;
        await delay(Number(wait));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answers[req.url] ?? {}));
});
peer.listen(9180, "127.0.0.1");
await once(peer, "listening");

const client = { ca: readFileSync("/etc/intercord-id/public/cert.pem"), socketPath };
const person = browser(client);
let first;
for (let i = 0; !first; i++) {
    try {
        first = await person.page("/pair");
    } catch (error) {
        if (!["ECONNREFUSED", "ENOENT"].includes(error.code) || i === 100) throw error;
        await delay(50);
    }
}
assert.ok(first.status === 200 && first.body.includes('name="handle"'));
say("open");
if (wait) {
    const { destinations: [target] } = JSON.parse(readFileSync("/etc/intercord-id/keys/identity.json"));
    const code = await pairingCode(client, { origin: target.origin, community_id: target.communityId });
    const { location } = await person.page("/sign-in", { nonce: (await enterCode(person, code)).nonce });
    const state = new URL(location).searchParams.get("state");
    const back = await person.page(callback + "?" + new URLSearchParams({ code: random(), iss: discord, state }));
    assert.equal(back.location, "/pair");
    assert.ok((await person.page("/pair")).body.includes("@alice"));
    say("signed-in");
    // units.sh ends this process.
    await delay(60_000);
}
process.exit(0);
