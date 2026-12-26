// The test networks. This process sits on the TURN host, which has a leg in each network and forwards nothing.
//
//   [client a] 10.77.1.0/24 --\                     /-- 10.77.3.0/24 [sfu]
//                              >-- [TURN host] ----
//   [client b] 10.77.2.0/24 --/     ip_forward = 0
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

export const NETWORKS = ["a", "b", "sfu"];
export const HOST = { a: "10.77.1.1", b: "10.77.2.1", sfu: "10.77.3.1" };
export const PEER = { a: "10.77.1.2", b: "10.77.2.2", sfu: "10.77.3.2" };

const ip = (...args) => execFileSync("ip", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function createNetworks() {
    ip("link", "set", "lo", "up");
    writeFileSync("/proc/sys/net/ipv4/ip_forward", "0");
    // Only IPv4 is routed here, so a stray IPv6 path cannot hide a leak.
    for (const scope of ["all", "default"]) writeFileSync(`/proc/sys/net/ipv6/conf/${scope}/disable_ipv6`, "1");
    for (const name of NETWORKS) {
        ip("netns", "add", name);
        ip("-n", name, "link", "set", "lo", "up");
        ip("link", "add", `to-${name}`, "type", "veth", "peer", "name", "uplink", "netns", name);
        ip("addr", "add", `${HOST[name]}/24`, "dev", `to-${name}`);
        ip("link", "set", `to-${name}`, "up");
        ip("-n", name, "addr", "add", `${PEER[name]}/24`, "dev", "uplink");
        ip("-n", name, "link", "set", "uplink", "up");
        // Everything has a route out, so a blocked address is blocked by the host and not by a missing route.
        ip("-n", name, "route", "add", "default", "via", HOST[name]);
    }
}

// A cable between two networks that bypasses the TURN host. Only the proofs use it.
export function addCable(one, two) {
    ip("-n", one, "link", "add", "cable", "type", "veth", "peer", "name", "cable", "netns", two);
    for (const [from, to] of [[one, two], [two, one]]) {
        ip("-n", from, "link", "set", "cable", "up");
        ip("-n", from, "route", "add", `${PEER[to]}/32`, "dev", "cable", "src", PEER[from]);
    }
    return () => ip("-n", one, "link", "del", "cable");
}

export function spawnIn(network, command, args, options) {
    return spawn("ip", ["netns", "exec", network, command, ...args], options);
}

export async function kill(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
}
