import {spawn} from "node:child_process";

const windows = process.platform === "win32";

// mix and elixir are batch files on Windows and can only start through cmd.exe. Arguments must need no quoting.
export function start(command, args, options) {
  if (!windows || !["mix", "elixir"].includes(command)) return spawn(command, args, options);
  if (args.some(arg => !/^[\w.:\\/=-]+$/.test(arg))) throw new Error("Unsafe argument for cmd.exe");
  return spawn("cmd.exe", ["/d", "/c", command, ...args], options);
}

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = start(command, args, {stdio: "inherit", ...options});
    child.once("error", reject);
    child.once("close", code => code ? reject(new Error(`${command} ${args[0]} exited with ${code}`)) : resolve());
  });
}
