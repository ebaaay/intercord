// The real SFU, services/sfu, for the real gateway. Needs root, see real-client.sh.
import { chownSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { as, COMMUNITY, GATEWAY_GROUP, GATEWAY_USER, grantKey, ORIGIN, SFU_USER } from "../lib/host.mjs";
import { deadline, until } from "../lib/util.mjs";

export const stub = false;

export default function createSfu({ spawnIn, kill, sfu, work }) {
    const directory = `${work}/sfu`;
    const socket = `${directory}/control.sock`;
    const said = [];
    let child = null;

    return {
        socket,
        async start() {
            mkdirSync(directory, { recursive: true, mode: 0o750 });
            chownSync(directory, SFU_USER, GATEWAY_GROUP);
            writeFileSync(`${directory}/config.json`, JSON.stringify({
                version: 1, socket, gateway_uid: GATEWAY_USER, media: `${sfu.address}:40000`, relay: sfu.host,
                communities: [{ origin: ORIGIN, community: COMMUNITY, public_key: grantKey() }]
            }), { mode: 0o644 });
            const started = child = spawnIn(sfu.network, ...as(SFU_USER, process.env.VOICE_IT_REAL_SFU_BIN, `${directory}/config.json`),
                { stdio: ["ignore", "ignore", "pipe"] });
            createInterface({ input: started.stderr }).on("line", line => said.push(line));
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
