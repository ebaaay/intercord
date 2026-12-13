import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";

import { frames } from "./frames.mjs";

// Only the fixed fixture parent drives these two private pipes. No CLI data,
// environment, network, dynamic imports or diagnostic output.
async function run() {
    if (process.argv[2] !== "--paired-fixture" || process.stdin.isTTY || process.stdout.isTTY ||
        !process.permission || process.permission.has("child")) return;

    const proof = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(proof).digest("base64url");
    let expected, receipt, waiting = false;
    const output = createWriteStream(null, { fd: 3 });
    const send = line => output.write(line + "\n");
    for await (const line of frames(process.stdin)) {
        if (!expected) {
            if (!/^begin (left|right)$/.test(line)) break;
            expected = line === "begin left" ? "202" : "303";
            send("approve " + challenge);
        } else if (!receipt) {
            const match = /^bound ([\w-]{43}) ([\w-]{43})$/.exec(line);
            if (!match) break;
            receipt = match[1];
            send("pair " + match[2]);
        } else if (waiting) {
            if (line === "result empty") send("empty");
            else if (line === "result " + expected) send("matched");
            else break;
            waiting = false;
        } else if (line === "eof") {
            // Close only the reply pipe. Stay alive until the parent closes its side.
            output.end();
        } else if (line === "cancel") {
            send("cancel " + receipt);
        } else if (line === "claim" || line === "wrong" || /^cross [\w-]{43}$/.test(line)) {
            const id = line.startsWith("cross ") ? line.slice(6) : receipt;
            const value = line === "wrong" ? randomBytes(32).toString("base64url") : proof;
            waiting = true;
            send("redeem " + id + " " + value);
        } else break;
    }
}

run().catch(() => { process.exitCode = 1; });
