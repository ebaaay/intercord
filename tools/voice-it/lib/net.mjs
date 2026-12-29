// The test networks. This process sits on the TURN host, which has a leg in each network and forwards nothing.
//
//   [client a] 10.77.1.0/24 --\                              /-- [SFU]
//                              >-- [TURN host, 10.77.0.1] ---
//   [client b] 10.77.2.0/24 --/        ip_forward = 0
//
// The TURN part owns the link to the SFU, because the deployed relay sets up its own.
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

// The one address that both clients use for TURN, like the public address of a real host.
export const TURN_ADDRESS = "10.77.0.1";
export const PLACES = {
    a: { network: "a", host: "10.77.1.1", address: "10.77.1.2" },
    b: { network: "b", host: "10.77.2.1", address: "10.77.2.2" }
};

export const ip = (...args) => execFileSync("ip", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function createNetwork({ network, host, address }) {
    ip("netns", "add", network);
    ip("-n", network, "link", "set", "lo", "up");
    ip("link", "add", `to-${network}`, "type", "veth", "peer", "name", "uplink", "netns", network);
    ip("addr", "add", `${host}/24`, "dev", `to-${network}`);
    ip("link", "set", `to-${network}`, "up");
    ip("-n", network, "addr", "add", `${address}/24`, "dev", "uplink");
    ip("-n", network, "link", "set", "uplink", "up");
    // Everything has a route out, so a blocked address is blocked by the host and not by a missing route.
    ip("-n", network, "route", "add", "default", "via", host);
}

export function createHost() {
    ip("link", "set", "lo", "up");
    ip("addr", "add", `${TURN_ADDRESS}/32`, "dev", "lo");
    writeFileSync("/proc/sys/net/ipv4/ip_forward", "0");
    // Only IPv4 is routed here, so a stray IPv6 path cannot hide a leak.
    for (const scope of ["all", "default"]) writeFileSync(`/proc/sys/net/ipv6/conf/${scope}/disable_ipv6`, "1");
    // Local addresses normally win over every rule. Make room for one that drops traffic to them.
    ip("rule", "add", "pref", "10", "lookup", "local");
    ip("rule", "del", "pref", "0");
    for (const place of Object.values(PLACES)) createNetwork(place);
}

// Drop all UDP from a client's network without telling it, as a strict firewall does.
export function blockUdp({ network }) {
    const rule = ["pref", "5", "iif", `to-${network}`, "ipproto", "udp", "blackhole"];
    ip("rule", "add", ...rule);
    return () => ip("rule", "del", ...rule);
}

// A bad line between a client and the TURN host, in both directions.
export function badLine({ network }, { loss, delay = 100, jitter = 10 }) {
    const quality = ["root", "netem", "limit", "5000", "delay", `${delay / 2}ms`, `${jitter}ms`, "loss", `${loss}%`];
    const ends = [["dev", `to-${network}`], ["dev", "uplink"]];
    const tc = (index, action, rest) => execFileSync(index ? "ip" : "tc",
        [...index ? ["netns", "exec", network, "tc"] : [], "qdisc", action, ...ends[index], ...rest], { stdio: ["ignore", "ignore", "pipe"] });
    for (const index of [0, 1]) tc(index, "replace", quality);
    return () => { for (const index of [0, 1]) tc(index, "del", ["root"]); };
}

// A cable between two networks that bypasses the TURN host. Only the proofs use it.
export function addCable(one, two) {
    ip("-n", one.network, "link", "add", "cable", "type", "veth", "peer", "name", "cable", "netns", two.network);
    for (const [from, to] of [[one, two], [two, one]]) {
        ip("-n", from.network, "link", "set", "cable", "up");
        ip("-n", from.network, "route", "add", `${to.address}/32`, "dev", "cable", "src", from.address);
    }
    return () => ip("-n", one.network, "link", "del", "cable");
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
