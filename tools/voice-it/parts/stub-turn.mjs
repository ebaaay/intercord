// TEST ONLY. A real coturn with settings made up for the test. The deployed configuration (15D) replaces this part.
import { createNetwork, kill } from "../lib/net.mjs";
import { RELAY_ONLY_TO, startCoturn } from "../lib/coturn.mjs";

export const stub = true;

export default function createTurn({ program, listen, secret, work, log }) {
    const sfu = { network: "sfu", host: "10.77.3.1", address: "10.77.3.2" };
    const ports = [49160, 49200];
    let child = null;
    return {
        sfu,
        ports,
        urls: ["udp", "tcp"].map(transport => `turn:${listen}:3478?transport=${transport}`),
        async createSfuNetwork() { createNetwork(sfu); },
        async start() {
            child = await startCoturn({
                program, listen, relay: sfu.host, ports, secret, work, output: log("coturn"), peers: RELAY_ONLY_TO(sfu.address)
            });
        },
        async kill() { if (child) await kill(child); },
        get pid() { return child?.pid ?? null; }
    };
}
