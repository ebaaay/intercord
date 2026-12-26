import { X509Certificate } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// For a disposable synthetic test checkout only. Do not install a CA,
// modify DNS, launch an app or accept an account or credential argument.
const [directory, gatewayPort, gatewayCa, issuerPort, issuerCa, ...extra] = process.argv.slice(2);
if (!directory || !issuerCa || extra.length) {
    throw new Error("Usage: node tools/stage-membership-lab.mjs <fresh Vencord checkout> <gateway port> <gateway CA> <issuer port> <issuer CA>");
}

function pin(port, file) {
    const ca = new X509Certificate(readFileSync(file));
    if (!ca.ca || !/^[1-9][0-9]{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
        throw new Error("Expected a test CA and a nonprivileged loopback port");
    }
    return { port: Number(port), ca: ca.toString() };
}

const gateway = pin(gatewayPort, gatewayCa);
const issuer = pin(issuerPort, issuerCa);
if (gateway.port === issuer.port || gateway.ca === issuer.ca) throw new Error("Keep operator and issuer separate");

const src = join(realpathSync(directory), "src");
const plugins = join(src, "userplugins");
if (!lstatSync(src).isDirectory() || !lstatSync(join(src, "plugins")).isDirectory()) throw new Error("Expected a Vencord checkout");
if (!lstatSync(plugins, { throwIfNoEntry: false })) mkdirSync(plugins);
if (!lstatSync(plugins).isDirectory()) throw new Error("Expected a private userplugins directory");
const dest = join(plugins, "intercord");
if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error("Use a fresh test checkout without Intercord");
cpSync(new URL("../apps/vencord/plugin/", import.meta.url), dest, { recursive: true, force: false, errorOnExist: true });

const source = join(dest, "identityLab.ts");
const marker = "export const identityLab: IdentityLab | undefined = undefined;";
const base = readFileSync(source, "utf8");
if (base.split(marker).length !== 2) throw new Error("Missing disabled membership route");

const adapter = `export const identityLab: IdentityLab = createLab({
    gateway: ${JSON.stringify(gateway)},
    issuer: ${JSON.stringify(issuer)},
    async pair(handle, signal) {
        const { response } = await dialog.showMessageBox({
            title: "Intercord ID: synthetic test",
            message: "Enter this code in the separate Intercord ID test browser.",
            detail: "Use only id.intercord.test/pair. Do not enter a Discord password or share this code.\\n\\n" + handle,
            buttons: ["Continue", "Cancel"], defaultId: 1, cancelId: 1, noLink: true, signal
        });
        if (response !== 0 || signal.aborted) throw new Error("Pairing cancelled");
    }
});`;
// The plugin has no lab route of its own. Its files are siblings once staged.
writeFileSync(join(dest, "labRoute.ts"), readFileSync(new URL("../apps/vencord/lab/labRoute.ts", import.meta.url), "utf8").replaceAll("../plugin/", "./"),
    { flag: "wx" });
writeFileSync(source, 'import { dialog } from "electron";\n\nimport { createLab } from "./labRoute";\n' + base.replace(marker, adapter));
console.log("Staged synthetic Intercord membership on loopback only. Use the separately authenticated test browser.");
