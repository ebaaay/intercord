// Starts coturn with test settings. The stub TURN part uses it, and so do the proofs that need a misconfigured relay.
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { DENY_ALL } from "./policy.mjs";
import { until } from "./util.mjs";

export const relayOnlyTo = (...allowed) => [
    ...DENY_ALL.map(range => `--denied-peer-ip=${range}`), ...allowed.map(range => `--allowed-peer-ip=${range}`)
];

export async function startCoturn({ program, listen, relay, ports, secret, work, output, peers, user }) {
    // The deployed firewall lets only the user of the relay through to the SFU.
    const command = user ? ["setpriv", `--reuid=${user}`, `--regid=${user}`, "--clear-groups", program] : [program];
    const child = spawn(command[0], [
        ...command.slice(1),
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
