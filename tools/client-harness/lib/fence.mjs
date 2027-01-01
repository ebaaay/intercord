// Runs inside new user, network, mount and process namespaces and starts one app in there. See vesktop.mjs.
// The app sees a loopback interface and nothing else. Two Unix sockets are the only way through: one to
// the server that plays the rest of the world (and downloads Discord's public files, see front.mjs), and one for the harness to reach the app's debugging port.
import {spawn, spawnSync} from "node:child_process";
import {createSocket} from "node:dgram";
import {lookup} from "node:dns/promises";
import {once} from "node:events";
import {existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync} from "node:fs";
import {connect, createServer} from "node:net";
import {homedir} from "node:os";
import {dirname, relative, sep} from "node:path";
import {pathToFileURL} from "node:url";
import {carryOut} from "./datagrams.mjs";

export const DEBUG_PORT = 9222;
// Inside the fence's own /run, so every session has its own under the same name.
export const RUN = "/run/intercord-harness";
const memberAddress = [1, 1, 1, 1];

export function interfaces(dev) {
  return dev.split("\n").slice(2).map(line => line.split(":")[0].trim()).filter(Boolean);
}

// The first question's name, and an answer that sends it to loopback. Only IPv4 gets an address.
export function answerName(query, member = false) {
  const labels = [];
  let at = 12;
  while (query[at]) {
    labels.push(query.toString("latin1", at + 1, at + 1 + query[at]));
    at += 1 + query[at];
  }
  const question = query.subarray(12, at + 5);
  const address = query.readUInt16BE(at + 1) === 1;
  const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, address ? 1 : 0, 0, 0, 0, 0]);
  const name = labels.join(".").toLowerCase();
  const ip = member && ["intercord.test", "id.intercord.test", "garden.intercord.test", "turn.intercord.test"].includes(name) ? memberAddress : [127, 0, 0, 1];
  const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...ip]);
  return {name, reply: Buffer.concat([header, question, ...address ? [answer] : []])};
}

const tell = (kind, value) => process.stdout.write(`fence-${kind} ${JSON.stringify(value)}\n`);

function command(name, ...args) {
  const {status, stderr, error} = spawnSync(name, args, {encoding: "utf8"});
  if (status !== 0) throw new Error(`${name} ${args[0]} failed: ${error?.message ?? stderr.trim()}`);
}

function relay(from, open) {
  const to = open();
  for (const [one, other] of [[from, to], [to, from]]) {
    one.on("error", () => other.destroy());
    one.on("close", () => other.destroy());
    one.pipe(other);
  }
}

// Replaces the user's home folder with an empty one that holds only the given folders. Everything else that
// this user may read, such as /tmp, stays readable.
function hideHome(home, folders) {
  const kept = folders.map(folder => realpathSync(folder)).filter(folder => folder.startsWith(home + sep));
  const aside = kept.map((_, index) => `${RUN}/kept-${index}`);
  kept.forEach((folder, index) => {
    mkdirSync(aside[index]);
    command("mount", "--rbind", folder, aside[index]);
  });
  command("mount", "-t", "tmpfs", "-o", "mode=755", "tmpfs", home);
  kept.forEach((folder, index) => {
    mkdirSync(folder, {recursive: true});
    command("mount", "--rbind", aside[index], folder);
  });
  return new Set(kept.map(folder => relative(home, folder).split(sep)[0]));
}

async function attempts(home, expected) {
  const tcp = (host, port) => new Promise(resolve => {
    const socket = connect({host, port, timeout: 3000}, () => {
      socket.destroy();
      resolve("connected");
    });
    socket.on("timeout", () => socket.destroy(new Error("no answer")));
    socket.on("error", error => resolve(error.code ?? error.message));
  });
  const udp = createSocket("udp4");
  const sent = new Promise(resolve => udp.send("harness", 53, "192.0.2.7", error => resolve(error?.code ?? "sent")));
  const results = {
    ipv4: await tcp("192.0.2.7", 443), ipv6: await tcp("2001:db8::7", 443), udp: await sent,
    bus: existsSync("/run/dbus/system_bus_socket") ? "reachable" : "hidden",
    home: readdirSync(home).filter(name => !expected.has(name)), name: (await lookup("guard-node.example")).address,
    fetch: await fetch("https://guard-node.example/").then(() => "answered", error => error.cause?.code ?? error.message)
  };
  udp.close();
  return results;
}

// Discord's live code runs in the renderer, so its process must be confined by Chromium's sandbox.
async function sandboxed(app) {
  for (let attempt = 0; attempt < 300; attempt++) {
    for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
      try {
        if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--type=renderer")) continue;
        const seccomp = /^Seccomp:\s*(\d)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
        // The filter is added just after the process starts.
        if (seccomp === "2") return {seccomp, separate: readlinkSync(`/proc/${pid}/ns/user`) !== readlinkSync(`/proc/${app}/ns/user`)};
      } catch {
        // It ended meanwhile.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return {seccomp: "0", separate: false};
}

async function main() {
  const {front, debug, folders, guestToken, uid, gid, args, env, probe, member, turn} = JSON.parse(process.argv[2]);
  const devices = interfaces(readFileSync("/proc/net/dev", "utf8"));
  if (devices.join() !== "lo") throw new Error("This network has a way out: " + devices.join());
  command("ip", "link", "set", "lo", "up");

  // Other programs on this machine listen on sockets in /run, and some would pass a request on.
  const resolver = realpathSync("/etc/resolv.conf");
  command("mount", "-t", "tmpfs", "-o", "mode=755", "tmpfs", "/run");
  mkdirSync(RUN + "/user", {recursive: true, mode: 0o700});
  if (guestToken) writeFileSync(RUN + "/guest", guestToken, {mode: 0o600});
  writeFileSync(RUN + "/resolv.conf", "nameserver 127.0.0.1\n");
  if (resolver.startsWith("/run/")) {
    mkdirSync(dirname(resolver), {recursive: true});
    writeFileSync(resolver, "nameserver 127.0.0.1\n");
  } else command("mount", "--bind", RUN + "/resolv.conf", resolver);

  const home = realpathSync(homedir());
  const visible = hideHome(home, folders);

  const names = createSocket("udp4");
  names.on("message", (query, {port, address}) => {
    const {name, reply} = answerName(query, member);
    tell("name", name);
    names.send(reply, port, address);
  });
  names.bind(53, "127.0.0.1");
  const world = createServer(socket => relay(socket, () => connect(front))).listen(443, "127.0.0.1");
  const listeners = [names, world];
  if (member) {
    // The ordinary native resolver requires a public address. This address belongs to lo only inside this namespace.
    const ip = memberAddress.join(".");
    command("ip", "address", "add", ip + "/32", "dev", "lo");
    listeners.push(createServer(socket => relay(socket, () => connect(front))).listen(443, ip));
    if (turn) {
      // Chromium makes calls only over an interface that is not loopback. Both ends of this one are in here, so it leads nowhere.
      command("ip", "link", "add", "call0", "type", "veth", "peer", "name", "call1");
      command("ip", "address", "add", "10.99.0.2/24", "dev", "call0");
      // An IPv6 address of its own would come a second later, and Chromium drops its requests when the network changes.
      for (const device of ["call0", "call1"]) command("ip", "link", "set", device, "addrgenmode", "none", "up");
      const datagrams = createSocket("udp4");
      carryOut(datagrams, () => connect(turn.udp));
      datagrams.bind(3478, ip);
      listeners.push(datagrams, createServer(socket => relay(socket, () => connect(turn.tcp))).listen(3478, ip));
    }
  }
  const inspector = createServer(socket => relay(socket, () => connect(DEBUG_PORT, "127.0.0.1"))).listen(debug);
  await Promise.all([...listeners, inspector].map(server => once(server, "listening")));

  if (probe) tell("probe", await attempts(home, visible));
  // A second user namespace takes the rights away that were needed until here.
  const app = spawn("unshare", ["--user", "--map-user=" + uid, "--map-group=" + gid, "--", ...args],
    {env: {...env, XDG_RUNTIME_DIR: RUN + "/user"}, stdio: ["ignore", "inherit", "inherit"]});
  app.on("error", error => { throw error; });
  app.on("close", code => {
    tell("exit", code);
    process.exit(1);
  });
  tell("sandbox", await sandboxed(app.pid));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
