// The relay and the voice service of a host, for member-voice. Runs as root in network and mount namespaces of its own,
// see voice.mjs, and everything in here disappears with them. The relay is coturn with the script, settings, private
// link and firewall of deploy/coturn, and the voice service is services/sfu as another user in the network of the relay.
import {execFileSync, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {chmodSync, chownSync, copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {connect, createServer} from "node:net";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import createSfu from "../../voice-it/parts/sfu.mjs";
import {admissionKey, GATEWAY_GROUP, GATEWAY_USER, TURN_USER} from "../../voice-it/lib/host.mjs";
import {kill, spawnIn} from "../../voice-it/lib/net.mjs";
import {until} from "../../voice-it/lib/util.mjs";
import {carryOn} from "./datagrams.mjs";

const [work, program] = process.argv.slice(2);
const deployed = fileURLToPath(new URL("../../../deploy/coturn", import.meta.url));
// It counts as public, as the address of a real host does. Nothing leaves this network.
const relay = {host: "11.77.0.1", port: 3478};
const link = "10.213.77";
const run = (command, ...args) => execFileSync(command, args, {stdio: ["ignore", "ignore", "inherit"]});

// Also after a failure. The harness could not end or remove what belongs to others.
let coturn, sfu;
process.on("exit", () => {
  coturn?.kill("SIGKILL");
  if (sfu?.pid) process.kill(sfu.pid, "SIGKILL");
  for (const name of readdirSync(work)) rmSync(join(work, name), {recursive: true, force: true});
});

// The names of networks go here. This one is not the machine's.
run("mount", "-t", "tmpfs", "-o", "mode=755", "tmpfs", "/run");
run("ip", "link", "set", "lo", "up");
run("ip", "address", "add", relay.host + "/32", "dev", "lo");

function put(path, text, user, group = user) {
  writeFileSync(path, text, {mode: 0o400});
  chownSync(path, user, group);
  return path;
}
const turn = join(work, "turn");
mkdirSync(turn);
for (const name of ["run", "credentials"]) {
  mkdirSync(join(turn, name), {mode: 0o700});
  chownSync(join(turn, name), TURN_USER, TURN_USER);
}
for (const [from, name] of [[program, "turnserver"], [join(deployed, "intercord-turn.sh"), "intercord-turn.sh"], [join(deployed, "turnserver.conf"), "turnserver.conf"]]) {
  copyFileSync(from, join(turn, name));
  chmodSync(join(turn, name), 0o755);
}
const secret = randomBytes(32).toString("hex");
put(join(turn, "credentials/secret"), secret + "\n", TURN_USER);
// The two secrets of the gateway.
put(join(work, "turn-secret"), secret + "\n", GATEWAY_USER, GATEWAY_GROUP);
put(join(work, "admission"), admissionKey, GATEWAY_USER, GATEWAY_GROUP);

const env = {
  PATH: process.env.PATH, INTERCORD_TURN_USER: process.env.INTERCORD_TURN_USER, INTERCORD_TURN_LISTEN: relay.host, INTERCORD_TURN_REALM: "turn.intercord.test",
  INTERCORD_TURN_LINK: link + ".0", INTERCORD_TURN_CERT: "none", RUNTIME_DIRECTORY: join(turn, "run"), CREDENTIALS_DIRECTORY: join(turn, "credentials")
};
const script = join(turn, "intercord-turn.sh");
execFileSync(script, ["link-up"], {env, stdio: ["ignore", "inherit", "inherit"]});
coturn = spawn("setpriv", [`--reuid=${TURN_USER}`, `--regid=${TURN_USER}`, "--clear-groups", script, "serve"], {env, stdio: ["ignore", "inherit", "inherit"]});
await until("coturn", 10_000, () => new Promise(done => {
  if (coturn.exitCode !== null) throw new Error("coturn stopped");
  const socket = connect(relay, () => { socket.destroy(); done(true); }).on("error", () => done(false));
}));
// Counts what arrives there. Nothing is changed or held back.
const inside = ["netns", "exec", "intercord-sfu", "nft"];
// As an argument, because nft 1.0.9 refuses the pipe of Node.
run("ip", ...inside, `table inet harness {
  set ports { type inet_service; size 65535; flags dynamic; counter; }
  chain arriving { type filter hook input priority 0; policy accept; meta l4proto udp update @ports { udp sport }; }
}`);
function received() {
  const {nftables} = JSON.parse(execFileSync("ip", [...inside, "-j", "list", "set", "inet", "harness", "ports"], {encoding: "utf8"}));
  const elements = nftables.find(({set}) => set)?.set.elem ?? [];
  return Object.fromEntries(elements.map(({elem: {val, counter: {packets, bytes}}}) => [val, {packets, bytes}]));
}
sfu = createSfu({spawnIn, kill, sfu: {network: "intercord-sfu", host: link + ".1", address: link + ".2"}, work});
await sfu.start();

// The fences reach the relay through these two, and nothing else.
for (const [name, carry] of [["turn-udp", stream => carryOn(stream, relay)], ["turn-tcp", stream => {
  const socket = connect(relay);
  for (const [one, other] of [[stream, socket], [socket, stream]]) {
    one.on("error", () => other.destroy());
    one.on("close", () => other.destroy());
    one.pipe(other);
  }
}]]) {
  const path = join(work, name);
  await new Promise(resolve => createServer(carry).listen(path, resolve));
  chownSync(path, GATEWAY_USER, GATEWAY_GROUP);
}
process.stdout.write("voice-ready\n");

// Each line asks for the counts. The harness closes this, also when it dies.
createInterface({input: process.stdin}).on("line", () => process.stdout.write(JSON.stringify(received()) + "\n")).on("close", () => process.exit(0));
