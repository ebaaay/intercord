import { X509Certificate } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";

const [, , checkout, ip, certificate] = process.argv;
if (!checkout || !existsSync(join(checkout, "src/plugins")) || !isIPv4(ip) || !certificate) {
    throw new Error("Usage: node tools/stage-lab.mjs <Vencord checkout> <lab IPv4> <Caddy root.crt>");
}
const root = new X509Certificate(readFileSync(certificate));
if (!root.ca) throw new Error("Expected a CA certificate");

const dest = join(checkout, "src/userplugins/intercord");
cpSync(new URL("../apps/vencord/plugin/", import.meta.url), dest, { recursive: true });
const route = JSON.stringify({ ip, ca: root.toString() });
writeFileSync(join(dest, "lab.ts"), `export const lab = ${route};\n`);
console.log(`Staged intercord.test at ${ip} with CA ${root.fingerprint256} in ${dest}`);
