// Make the private folder that the sign-in service reads, or give an existing
// one new settings. intercord-id.sh installs this file next to the service's
// source and runs it as root. See README.md in this folder.
//   create SETTINGS   once, makes every key
//   update SETTINGS   later, keeps every key
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, X509Certificate } from "node:crypto";
import {
    chmodSync, chownSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
    renameSync, rmSync, writeFileSync
} from "node:fs";
import { join } from "node:path";

import { startIdentity } from "./src/startIdentity.mjs";

const root = "/etc/intercord-id";
const user = "intercord-id";
const keysFolder = join(root, "keys");
const names = { signingSeed: "signing-key", memberKey: "member-key", sessionKey: "session-key", cert: "cert.pem", key: "key.pem" };
const settingNames = ["issuer", "clientId", "destinations"];
// The unit lets the service listen only here, and the web server expects it.
const socket = "/run/intercord-id/web.sock";

class Refusal extends Error {}
const refuse = text => { throw new Refusal(text); };
const sha256 = data => createHash("sha256").update(data).digest("hex");

function readSettings(path) {
    let settings;
    try {
        settings = JSON.parse(readFileSync(path, "utf8"));
    } catch {
        refuse("The settings file cannot be read as JSON.");
    }
    const found = Object.keys(settings ?? {});
    if (found.length !== settingNames.length || !settingNames.every(name => found.includes(name))) {
        refuse("The settings file needs exactly these fields: " + settingNames.join(", ") + ".");
    }
    // This goes into a file for openssl.
    if (!/^https:\/\/[a-z0-9.-]{1,253}$/.test(settings.issuer)) refuse("issuer must be an address such as https://id.example, without a path.");
    return settings;
}

// Only this machine connects to the service, and the ingress trusts exactly
// this certificate, so it may live long. It is not an authority.
function makeCertificate(host) {
    const folder = mkdtempSync(join(root, ".certificate-"));
    try {
        const at = name => join(folder, name);
        writeFileSync(at("config"), [
            "[req]", "prompt = no", "distinguished_name = name", "x509_extensions = leaf",
            "[name]", "CN = Intercord ID",
            "[leaf]", "basicConstraints = critical, CA:FALSE", "keyUsage = critical, digitalSignature",
            "extendedKeyUsage = serverAuth", "subjectAltName = DNS:" + host, ""
        ].join("\n"));
        execFileSync("openssl", [
            "req", "-x509", "-config", at("config"), "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-noenc",
            "-days", "3650", "-keyout", at("key"), "-out", at("cert")
        ], { stdio: "ignore" });
        return { cert: readFileSync(at("cert")), key: readFileSync(at("key")) };
    } finally {
        rmSync(folder, { recursive: true });
    }
}

function publicKey(seed) {
    const prefix = Buffer.from("302e020100300506032b657004220420", "hex");
    const key = createPrivateKey({ key: Buffer.concat([prefix, seed]), format: "der", type: "pkcs8" });
    return Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url");
}

// Start the real service once on a free port of this machine. It contacts
// nobody. What it accepts here, it accepts later.
async function configure(settings, keys) {
    const { issuer, clientId, destinations } = settings;
    const config = {
        mode: "provider", issuer, clientId,
        tlsSha256: sha256(new X509Certificate(keys.cert).raw), publicKeySha256: sha256(publicKey(keys.signingSeed)), destinations
    };
    try {
        const service = await startIdentity({ ...config, port: 0 }, keys);
        await service.close();
    } catch (error) {
        refuse(error?.report?.replace("identity.json", "Settings") ?? "The sign-in service does not accept these settings and keys.");
    }
    return { ...config, socket };
}

function save(path, data, mode, owner) {
    const file = openSync(path, "wx", mode);
    try {
        writeFileSync(file, data);
        fsyncSync(file);
    } finally {
        closeSync(file);
    }
    if (owner) chownSync(path, owner.uid, owner.gid);
}

// So that a name survives a power cut, too.
function syncFolder(path) {
    const folder = openSync(path, "r");
    fsyncSync(folder);
    closeSync(folder);
}

function replace(path, data, mode, owner) {
    rmSync(path + ".new", { force: true });
    save(path + ".new", data, mode, owner);
    renameSync(path + ".new", path);
}

// What the web server and the people who run the communities need. The keys are
// saved by now, so a failure here must not sound as if nothing had happened.
function publish(config, keys) {
    const key = publicKey(keys.signingSeed);
    let missing = "";
    try {
        writePublic(keys, key);
    } catch {
        missing = "\nBUT the files in " + join(root, "public") + " could not be written. Run update-settings with the same settings to try again.";
        process.exitCode = 1;
    }
    return "Public signing key: " + key.toString("base64") + "\npublicKeySha256: " + config.publicKeySha256 +
        "\ntlsSha256: " + config.tlsSha256 + missing;
}

function writePublic(keys, key) {
    const folder = join(root, "public");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o755);
    for (const [name, data] of [["cert.pem", keys.cert], ["signing-public-key", key]]) {
        replace(join(folder, name), data, 0o644);
        chmodSync(join(folder, name), 0o644);
    }
}

async function create(settings, owner) {
    if (existsSync(keysFolder)) refuse(keysFolder + " already exists. Nothing was changed. New keys would give every member a new ID.");
    const keys = {
        signingSeed: randomBytes(32), memberKey: randomBytes(32), sessionKey: randomBytes(32),
        ...makeCertificate(settings.issuer.slice(8))
    };
    const config = await configure(settings, keys);
    // The folder gets its name only when it is complete.
    const folder = mkdtempSync(join(root, ".keys-"));
    try {
        for (const [field, name] of Object.entries(names)) save(join(folder, name), keys[field], 0o400, owner);
        save(join(folder, "identity.json"), JSON.stringify(config) + "\n", 0o400, owner);
        chownSync(folder, owner.uid, owner.gid);
        chmodSync(folder, 0o500);
        syncFolder(folder);
        renameSync(folder, keysFolder);
        syncFolder(root);
    } catch (error) {
        rmSync(folder, { recursive: true, force: true });
        throw error;
    }
    return "Made new keys in " + keysFolder + ". Back them up now.\n" + publish(config, keys);
}

async function update(settings, owner) {
    if (!existsSync(keysFolder)) refuse(keysFolder + " does not exist. Run intercord-id.sh create-keys first.");
    const keys = Object.fromEntries(Object.entries(names).map(([field, name]) => [field, readFileSync(join(keysFolder, name))]));
    const { issuer } = JSON.parse(readFileSync(join(keysFolder, "identity.json"), "utf8"));
    if (settings.issuer !== issuer) refuse("issuer cannot change, because every member ID depends on it.");
    const config = await configure(settings, keys);
    replace(join(keysFolder, "identity.json"), JSON.stringify(config) + "\n", 0o400, owner);
    return "Saved the settings with the same keys. Restart the service to use them.\n" + publish(config, keys);
}

try {
    const [action, path, ...rest] = process.argv.slice(2);
    const run = { create, update }[action];
    if (!run || !path || rest.length) refuse("Usage: keys.mjs create|update SETTINGS");
    if (process.platform !== "linux" || process.getuid() !== 0) refuse("Run this as root on the Linux machine of the sign-in service.");
    const id = flag => Number(execFileSync("id", [flag, user], { stdio: ["ignore", "pipe", "ignore"] }));
    let owner;
    try {
        owner = { uid: id("-u"), gid: id("-g") };
    } catch {
        refuse("The user " + user + " does not exist. Run intercord-id.sh install first.");
    }
    process.umask(0o077);
    // Private keys that an interrupted run left behind. Only one run at a time
    // gets here.
    for (const name of readdirSync(root)) {
        if (/^\.(?:keys|certificate)-/.test(name)) rmSync(join(root, name), { recursive: true });
    }
    console.log(await run(readSettings(path), owner));
} catch (error) {
    // Any other message could quote a file.
    console.error(error instanceof Refusal ? error.message : "It failed. " + (existsSync(keysFolder) ? "The keys in " + keysFolder + " are complete. Run update-settings with your settings." : "No keys were made."));
    process.exitCode = 1;
}
