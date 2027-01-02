// The test networks. This process sits on the TURN host, which has a leg in each network and forwards nothing.
//
//   [client a] 10.77.1.0/24 --\                              /-- [SFU]
//                              >-- [TURN host, 10.77.0.1] ---
//   [client b] 10.77.2.0/24 --/        ip_forward = 0
//
// The TURN part owns the link to the SFU, because the deployed relay sets up its own.
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

// The one address that all clients use for TURN, like the public address of a real host. A run with real parts takes one
// that counts as public, as the client does. Nothing leaves the sandbox.
export const TURN_ADDRESS = process.env.VOICE_IT_ADDRESS || "10.77.0.1";
export const PLACES = {
    a: { network: "a", host: "10.77.1.1", address: "10.77.1.2" },
    b: { network: "b", host: "10.77.2.1", address: "10.77.2.2" }
};

// Only in the runs with real parts.
export const MORE_PLACES = { c: { network: "c", host: "10.77.4.1", address: "10.77.4.2" } };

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

// The same for one TCP port of the host, without an answer.
export function blockPort({ network }, port) {
    const rule = ["pref", "5", "iif", `to-${network}`, "ipproto", "tcp", "dport", String(port), "blackhole"];
    ip("rule", "add", ...rule);
    return () => ip("rule", "del", ...rule);
}

// Takes a client to another network, as when a laptop leaves the office: first the old one goes, then the new one comes,
// with another address and another way to the host. The result takes it back.
export function moveClient({ network, address, host }) {
    const next = { host: "10.77.5.1", address: "10.77.5.2" };
    // Without its address as well, or the client could go on sending from it.
    ip("-n", network, "addr", "flush", "dev", "uplink");
    ip("-n", network, "link", "set", "uplink", "down");
    ip("link", "add", "to-elsewhere", "type", "veth", "peer", "name", "elsewhere", "netns", network);
    ip("addr", "add", `${next.host}/24`, "dev", "to-elsewhere");
    ip("link", "set", "to-elsewhere", "up");
    ip("-n", network, "addr", "add", `${next.address}/24`, "dev", "elsewhere");
    ip("-n", network, "link", "set", "elsewhere", "up");
    ip("-n", network, "route", "add", "default", "via", next.host);
    const back = () => {
        ip("link", "del", "to-elsewhere");
        ip("-n", network, "addr", "add", `${address}/24`, "dev", "uplink");
        ip("-n", network, "link", "set", "uplink", "up");
        ip("-n", network, "route", "replace", "default", "via", host);
    };
    // How many packets have come from the client and gone to it over the new network.
    const packets = () => ["rx", "tx"].map(way => JSON.parse(ip("-s", "-j", "link", "show", "to-elsewhere"))[0].stats64[way].packets);
    return Object.assign(back, { address: next.address, packets, unplug: () => ip("link", "set", "to-elsewhere", "down") });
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
