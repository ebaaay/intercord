// The pinned Vencord source and its locked dependencies, for the type check and the test build.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const vencord = {
  repository: "https://github.com/Vendicated/Vencord",
  commit: "39263b01c71bc93d0c31dab5df4d28dfc99f29aa"
};

const tool = fileURLToPath(new URL(".", import.meta.url));
// Outside the repository, so the download cannot be committed or linted.
const userCache = process.env.XDG_CACHE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA) || join(homedir(), ".cache");
const cache = resolve(process.env.INTERCORD_TYPES_CACHE || join(userCache, "intercord-plugin-types"));
const prefix = join(cache, `vencord-${vencord.commit.slice(0, 12)}`);
// Holds the path of the finished checkout.
const pointer = prefix + ".path";

function run(command, args, cwd) {
  const { status, error } = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} ${args.join(" ")} exited with ${status}`);
}

function readyCheckout() {
  if (!existsSync(pointer)) return;
  const checkout = readFileSync(pointer, "utf8");
  if (existsSync(checkout)) return checkout;
  rmSync(pointer, { force: true });
}

function npmCli() {
  const beside = ["node_modules/npm/bin/npm-cli.js", "../lib/node_modules/npm/bin/npm-cli.js"].map(path => join(dirname(process.execPath), path));
  const cli = [process.env.npm_execpath, ...beside].find(path => path && existsSync(path));
  if (!cli) throw new Error("Could not find npm. Use the npm script.");
  return cli;
}

// Download the pinned commit into an empty folder and install its locked dependencies.
// Git checks what it fetches against the commit, and pnpm checks each package against the lockfile.
// No install script runs: neither the type check nor a build needs one.
export function downloadVencord(work) {
  const checkout = join(work, "vencord");
  const pnpm = join(work, "pnpm");
  mkdirSync(checkout);
  mkdirSync(pnpm);
  const git = (...args) => run("git", args, checkout);
  git("init", "--quiet");
  git("fetch", "--quiet", "--depth", "1", vencord.repository, vencord.commit);
  git("checkout", "--quiet", "--force", vencord.commit);
  for (const name of ["package.json", "package-lock.json"]) cpSync(join(tool, name), join(pnpm, name));
  run(process.execPath, [npmCli(), "ci", "--ignore-scripts", "--no-audit", "--no-fund"], pnpm);
  run(process.execPath, [join(pnpm, "node_modules/pnpm/bin/pnpm.mjs"), "install", "--frozen-lockfile", "--ignore-scripts",
    "--store-dir", join(cache, "pnpm-store")], checkout);
  return checkout;
}

// The shared copy for the type check. Two first runs may overlap, so each prepares its own folder and
// the first to finish publishes it. The folder itself cannot be renamed into place, because pnpm links
// packages by absolute path on Windows.
export function prepareVencord() {
  const ready = readyCheckout();
  if (ready) return ready;
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(prefix + "-");
  try {
    const checkout = downloadVencord(work);
    const draft = join(work, "path");
    writeFileSync(draft, checkout);
    // Unlike a rename, a link never replaces a checkout that another run already uses.
    linkSync(draft, pointer);
    return checkout;
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    const other = error.code === "EEXIST" && readyCheckout();
    if (other) return other;
    throw error;
  }
}
