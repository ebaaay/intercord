import { X509Certificate } from "node:crypto";
import { cpSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";

const [, , checkout, ip, certificate, guestFile] = process.argv;
if (!checkout || !isIPv4(ip) || !certificate ||
    !statSync(join(checkout, "src/plugins"), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Usage: node tools/stage-lab.mjs <Vencord checkout> <lab IPv4> <Caddy root.crt> [guest token file]");
}
const root = new X509Certificate(readFileSync(certificate));
if (!root.ca) throw new Error("Expected a CA certificate");

const dest = join(checkout, "src/userplugins/intercord");
cpSync(new URL("../apps/vencord/plugin/", import.meta.url), dest, { recursive: true });
const route = JSON.stringify({ ip, ca: root.toString() });
// Never embed a credential in the generated source, bundle or source map.
const guest = guestFile ? `import { readFileSync } from "node:fs";
function readGuestToken() {
    try { return readFileSync(${JSON.stringify(resolve(guestFile))}, "utf8").trim(); }
    catch { return undefined; }
}
` : "";
writeFileSync(join(dest, "lab.ts"), `${guest}export const lab = { ...${route}, token: ${guestFile ? "readGuestToken()" : "undefined"} };\n`);
console.log(`Staged intercord.test at ${ip} with CA ${root.fingerprint256} in ${dest}`);
