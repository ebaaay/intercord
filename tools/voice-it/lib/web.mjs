// The nginx configuration of deploy/web in front of the gateway, with its limits. Only the addresses, the folders and the
// gateway's port differ from what deploy/web/intercord-web.sh writes, because there is no systemd and no second machine.
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmodSync, chownSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { as, GATEWAY_GROUP, GATEWAY_USER } from "./host.mjs";
import { until } from "./util.mjs";

const deployed = name => readFileSync(new URL(`../../../deploy/web/${name}`, import.meta.url), "utf8");

export async function startWeb({ certificate, gateway, port, name, work, output }) {
    const directory = `${work}/web`;
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(`${directory}/cache`, { recursive: true });
    for (const file of ["key", "cert"]) copyFileSync(certificate[file], `${directory}/${file}`);
    const fill = (text, values) => Object.entries(values).reduce((done, [key, value]) => done.replaceAll(`@${key}@`, () => value), text);
    const listen = `127.0.0.1:${port} ssl`;
    const server = fill(deployed("community.conf"), {
        LISTEN: listen, NAME: name, PATTERN: name.replaceAll(".", "\\."), SCHEME: "",
        CERTIFICATE: `ssl_certificate ${directory}/cert; ssl_certificate_key ${directory}/key;`
    });
    const text = fill(deployed("nginx.conf"), {
        LISTEN: listen, SERVERS: server, CLIENT: "ssl_protocols TLSv1.2 TLSv1.3;", REJECT: "ssl_reject_handshake on;", SCHEME: ""
    }).replaceAll("unix:/run/intercord-gateway/web.sock", `127.0.0.1:${gateway}`)
        .replaceAll("/var/cache/intercord-web", `${directory}/cache`).replaceAll("/run/intercord-web", directory);
    writeFileSync(`${directory}/nginx.conf`, text);
    for (const path of ["", "/cache", "/key", "/cert", "/nginx.conf"]) {
        chownSync(directory + path, GATEWAY_USER, GATEWAY_GROUP);
        chmodSync(directory + path, ["", "/cache"].includes(path) ? 0o700 : 0o400);
    }
    const child = spawn(...as(GATEWAY_USER, "nginx", "-e", "stderr", "-c", `${directory}/nginx.conf`), { stdio: ["ignore", output, output] });
    await until("the web server", 5000, () => new Promise((resolve, reject) => {
        if (child.exitCode !== null) return reject(new Error(`nginx stopped with ${child.exitCode}`));
        const socket = connect({ host: "127.0.0.1", port });
        socket.on("connect", () => { socket.destroy(); resolve(true); }).on("error", () => resolve(false));
    }));
    // Otherwise a check of a bad certificate could meet an earlier server with a good one.
    const served = execFileSync("openssl", ["s_client", "-connect", `127.0.0.1:${port}`, "-servername", name], { input: "", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
    if (new X509Certificate(served).fingerprint256 !== new X509Certificate(readFileSync(certificate.cert)).fingerprint256) throw new Error("the web server serves another certificate");
    return {
        // Killed the hard way, its workers would live on and go on answering.
        async stop() {
            if (child.exitCode !== null) return;
            child.kill("SIGTERM");
            await once(child, "exit");
        }
    };
}
