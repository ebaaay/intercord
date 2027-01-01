// The real SFU, services/sfu, for the real gateway. Needs root, see real-client.sh.
import { spawn } from "node:child_process";
import { chownSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { as, COMMUNITY, GATEWAY_GROUP, GATEWAY_USER, grantKey, ORIGIN, SFU_USER } from "../lib/host.mjs";
import { deadline, until } from "../lib/util.mjs";

export const stub = false;

export default function createSfu({ spawnIn, kill, sfu, work }) {
    const directory = `${work}/sfu`;
    const socket = `${directory}/control.sock`;
    // Only for the checks of the grants. The other groups have the gateway and the SFU connected directly.
    const tapped = ["lease", "restarts"].includes(process.env.VOICE_IT_GROUP) ? `${work}/gateway/tap.sock` : null;
    const opened = [], waiting = new Map();
    // What the running one has said. The words of an earlier one would say that the gateway is connected.
    let said = [];
    let heard = sfu.host;
    let child = null, tap = null, asked = 0;
    async function startTap() {
        const started = tap = spawn(...as(GATEWAY_USER, process.execPath, fileURLToPath(new URL("../lib/tap.mjs", import.meta.url)), tapped, socket),
            { stdio: ["pipe", "pipe", "inherit"] });
        await deadline("the tap", 5000, new Promise((resolve, reject) => {
            started.on("exit", () => reject(new Error("the tap stopped")));
            createInterface({ input: started.stdout }).on("line", line => {
                const { ready, sent, answer } = JSON.parse(line);
                if (ready) resolve();
                if (sent?.type === "open") opened.push(sent);
                if (answer) waiting.get(answer.id)?.(answer);
            });
        }));
    }

    return {
        socket: tapped ?? socket,
        startTap: async () => { if (tapped && !tap) await startTap(); },
        /** What the gateway has asked the SFU to open, in order. */
        opened: () => opened,
        /** Ask the SFU to open the same again, over the gateway's own connection. */
        ask({ version: _version, id: _id, ...request }) {
            const id = asked += 1;
            tap.stdin.write(JSON.stringify({ ...request, id }) + "\n");
            return deadline("an answer of the SFU", 5000, new Promise(resolve => { waiting.set(2 ** 52 + id, resolve); })).finally(() => waiting.delete(2 ** 52 + id));
        },
        /** Only for a proof: with the address of a client in place of the relay's. */
        async restartFor(relay = sfu.host) {
            await this.kill();
            heard = relay;
            await this.start();
            await this.connected();
        },
        async start() {
            mkdirSync(directory, { recursive: true, mode: 0o750 });
            chownSync(directory, SFU_USER, GATEWAY_GROUP);
            writeFileSync(`${directory}/config.json`, JSON.stringify({
                version: 1, socket, gateway_uid: GATEWAY_USER, media: `${sfu.address}:40000`, relay: heard,
                communities: [{ origin: ORIGIN, community: COMMUNITY, public_key: grantKey() }]
            }), { mode: 0o644 });
            const lines = said = [];
            const started = child = spawnIn(sfu.network, ...as(SFU_USER, process.env.VOICE_IT_REAL_SFU_BIN, `${directory}/config.json`),
                { stdio: ["ignore", "ignore", "pipe"] });
            createInterface({ input: started.stderr }).on("line", line => lines.push(line));
            await deadline("the SFU", 5000, until("the SFU being ready", 4500, () => {
                if (started.exitCode !== null) throw new Error(`the SFU stopped: ${said.join("; ")}`);
                return said.some(line => line.includes("sfu: ready"));
            }));
        },
        async kill() { if (child) await kill(child); },
        get pid() { return child?.pid ?? null; },
        connected: () => until("the gateway's connection to the SFU", 15_000,
            () => said.findLast(line => line.includes("the gateway "))?.includes("the gateway connected") ?? false)
    };
}
