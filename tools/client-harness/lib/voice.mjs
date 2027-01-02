// Starts voice-host.mjs, and makes the microphone of each window. Needs sudo without a password, because the relay makes
// networks and the relay and the voice service need users of their own. Use it only on a machine that will be thrown away.
import {once} from "node:events";
import {chmod, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {writeTone} from "../../voice-it/lib/tone.mjs";
import {repository} from "./config.mjs";
import {run, start} from "./exec.mjs";

// The user of the relay, one that every Linux has and that runs nothing else in there.
const relayUser = {name: "daemon", id: 1};

// tones has the frequency of each window's microphone, by the name of its bridge.
export async function startVoice(tones) {
  const program = process.env.INTERCORD_TEST_TURNSERVER;
  if (!program) throw new Error("Set INTERCORD_TEST_TURNSERVER to the turnserver that deploy/coturn/build.sh has made");
  const directory = await mkdtemp(join(tmpdir(), "ic-voice-"));
  // Others may pass, but not look.
  await chmod(directory, 0o711);
  const work = join(directory, "host");
  // Cargo keeps what it has built, so only the first run waits for it.
  const target = process.env.CARGO_TARGET_DIR ?? join(repository, "services/sfu/target");
  let child, closed;
  async function stop() {
    if (child) {
      child.stdin.end();
      const [status] = await closed;
      if (status !== 0) throw new Error("The voice host did not end well");
    }
    await rm(directory, {recursive: true, force: true});
  }
  try {
    await run("mkdir", ["-m", "711", work]);
    await run("cargo", ["build", "--locked", "--quiet", "--manifest-path", "services/sfu/Cargo.toml", "--target-dir", target], {cwd: repository});
    const sfu = join(directory, "intercord-sfu");
    await run("install", ["-m", "755", join(target, "debug", "intercord-sfu"), sfu]);
    const sounds = Object.fromEntries(Object.entries(tones).map(([via, hz]) => [via, join(directory, hz + ".wav")]));
    for (const [via, hz] of Object.entries(tones)) writeTone(sounds[via], hz);
    child = start("sudo", ["-n", "env", "PATH=" + process.env.PATH, "VOICE_IT_UID=" + process.getuid(), "VOICE_IT_GID=" + process.getgid(),
      "VOICE_IT_TURN_USER=" + relayUser.id, "INTERCORD_TURN_USER=" + relayUser.name, "VOICE_IT_REAL_SFU_BIN=" + sfu,
      // Not in a process namespace of its own: the voice service asks the kernel who the gateway is, and would get no answer.
      "unshare", "--net", "--mount", "--fork", "--kill-child",
      process.execPath, fileURLToPath(new URL("voice-host.mjs", import.meta.url)), work, program], {stdio: ["pipe", "pipe", "inherit"]});
    closed = once(child, "close");
    const lines = createInterface({input: child.stdout});
    await Promise.race([
      once(lines, "line"), closed.then(() => { throw new Error("The voice host did not start"); })
    ]);
    return {work, stop, turn: {host: "turn.intercord.test", udp: join(work, "turn-udp"), tcp: join(work, "turn-tcp")}, sound: via => sounds[via],
      // Packets and bytes that reached the voice service so far, by the port at the relay that they came from.
      async received() {
        child.stdin.write("received\n");
        const [line] = await once(lines, "line", {signal: AbortSignal.timeout(5000)});
        return JSON.parse(line);
      }};
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
