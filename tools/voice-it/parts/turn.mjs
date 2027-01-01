// The relay as deploy/coturn sets it up: its own script, configuration, user, private link, routes and firewall table.
// The sandbox stands in for the host, and systemd is missing. deploy/coturn/test/units.sh checks the units themselves.
// Needs root, see real-client.sh.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, chownSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { TURN_USER } from "../lib/host.mjs";
import { kill } from "../lib/net.mjs";
import { createAuthority, TURN_NAME, trustInChromium } from "../lib/tls.mjs";
import { until } from "../lib/util.mjs";

export const stub = false;

const DEPLOYED = fileURLToPath(new URL("../../../deploy/coturn", import.meta.url));
const LINK = "10.213.77";

const listening = (host, port) => new Promise(done => {
    const socket = connect({ host, port });
    socket.on("connect", () => { socket.destroy(); done(true); }).on("error", () => done(false));
});

export default function createTurn({ program, listen, secret, work, log }) {
    const directory = `${work}/turn`;
    const script = `${directory}/intercord-turn.sh`;
    const authority = createAuthority(`${work}/authority`);
    const mine = (path, mode) => { chownSync(path, TURN_USER, TURN_USER); chmodSync(path, mode); };
    mkdirSync(`${directory}/tls`, { recursive: true });
    for (const name of ["run", "credentials"]) {
        mkdirSync(`${directory}/${name}`);
        mine(`${directory}/${name}`, 0o700);
    }
    for (const [from, to] of [[program, "turnserver"], [`${DEPLOYED}/intercord-turn.sh`, "intercord-turn.sh"], [`${DEPLOYED}/turnserver.conf`, "turnserver.conf"]]) {
        copyFileSync(from, `${directory}/${to}`);
        chmodSync(`${directory}/${to}`, 0o755);
    }
    writeFileSync(`${directory}/credentials/secret`, `${secret}\n`);
    mine(`${directory}/credentials/secret`, 0o400);
    chmodSync(directory, 0o755);
    chmodSync(`${directory}/tls`, 0o755);
    function useCertificate({ key, cert }) {
        for (const [from, name] of [[cert, "cert.pem"], [key, "key.pem"]]) {
            // A file of root can be replaced only as a new one.
            rmSync(`${directory}/tls/${name}`, { force: true });
            copyFileSync(from, `${directory}/tls/${name}`);
            mine(`${directory}/tls/${name}`, 0o400);
        }
    }
    useCertificate(authority.sign(TURN_NAME));
    trustInChromium(authority);

    const env = {
        PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
        INTERCORD_TURN_LISTEN: listen, INTERCORD_TURN_REALM: TURN_NAME, INTERCORD_TURN_LINK: `${LINK}.0`,
        INTERCORD_TURN_CERT: `${directory}/tls/cert.pem`, INTERCORD_TURN_KEY: `${directory}/tls/key.pem`,
        RUNTIME_DIRECTORY: `${directory}/run`, CREDENTIALS_DIRECTORY: `${directory}/credentials`
    };
    const sfu = { network: "intercord-sfu", host: `${LINK}.1`, address: `${LINK}.2` };
    let child = null;
    return {
        sfu, authority, useCertificate,
        ports: [50_000, 50_999],
        // The three of docs/voice-turn.md.
        urls: [
            `turn:${TURN_NAME}:3478?transport=udp`, `turn:${TURN_NAME}:3478?transport=tcp`, `turns:${TURN_NAME}:5349?transport=tcp`
        ],
        async createSfuNetwork() {
            execFileSync(script, ["link-up"], { env, stdio: ["ignore", "inherit", "inherit"] });
        },
        async start() {
            const output = log("coturn");
            const started = child = spawn("setpriv", [`--reuid=${TURN_USER}`, `--regid=${TURN_USER}`, "--clear-groups", script, "serve"],
                { env, stdio: ["ignore", output, output] });
            for (const port of [3478, 5349]) await until(`coturn listening on port ${port}`, 10_000, async () => {
                if (started.exitCode !== null) throw new Error(`coturn stopped with ${started.exitCode}`);
                return await listening(listen, port);
            });
        },
        async kill() { if (child) await kill(child); },
        get pid() { return child?.pid ?? null; }
    };
}
