// The repository's real gateway as a disposable lab host, for the checks in this
// folder. Not for Windows, where mix is a script that Node cannot start.
import {spawn, spawnSync} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:net";
import {createInterface} from "node:readline";

// Always, because the checks start whatever is compiled.
export function compileGateway() {
  if (process.platform === "win32") throw new Error("This check does not run on Windows. Use Linux, macOS or WSL.");
  const {status, error} = spawnSync("mix", ["compile"], {env: {...process.env, MIX_ENV: "prod"}, stdio: ["ignore", "ignore", "inherit"]});
  if (error || status !== 0) throw new Error("The gateway does not compile", {cause: error});
}

export async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const {port} = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
}

export async function withGateway(env, check) {
  // Mix starts the endpoint before evaluating this expression. Closing stdin
  // also lets the disposable instance exit if the parent goes away.
  const child = spawn("mix", [
    "run", "--no-compile", "--no-deps-check", "-e", 'IO.puts("actions-ready"); IO.read(:line)'
  ], {env, stdio: ["pipe", "pipe", "inherit"]});
  const stopped = new Promise(resolve => child.once("close", resolve));
  let timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    const output = createInterface({input: child.stdout});
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      output.on("line", line => {
        if (line === "actions-ready") resolve();
      });
      output.once("close", () => reject(new Error("Gateway stopped or took over 60 seconds before startup")));
    });
    // The check has its own time limits. On a busy machine it may take longer.
    clearTimeout(timeout);
    return await check();
  } finally {
    clearTimeout(timeout);
    timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdin.end();
    await stopped;
    clearTimeout(timeout);
  }
}
