// Starts coturn with test settings. The stub TURN part uses it, and so do the proofs that need a misconfigured relay.
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { until } from "./util.mjs";

export const RELAY_ONLY_TO = address => ["--denied-peer-ip=0.0.0.0-255.255.255.255", `--allowed-peer-ip=${address}`];

export async function startCoturn({ program, listen, relay, ports, secret, work, output, peers }) {
    const child = spawn(program, [
        "-n", "--use-auth-secret", `--static-auth-secret=${secret}`, "--realm=intercord.test",
        `--listening-ip=${listen}`, `--relay-ip=${relay}`, `--min-port=${ports[0]}`, `--max-port=${ports[1]}`, ...peers,
        "--no-tcp-relay", "--no-tls", "--no-cli", "--no-multicast-peers",
        "--log-file=stdout", "--simple-log", `--pidfile=${work}/turnserver.pid`
    ], { stdio: ["ignore", output, output] });
    await until("coturn listening", 5000, () => new Promise(done => {
        const socket = connect({ host: listen, port: 3478 });
        socket.on("connect", () => { socket.destroy(); done(true); }).on("error", () => done(false));
    }));
    return child;
}
