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
  const { status, error } = spawnSync(command, args, { cwd, env: gitEnv(), stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} ${args.join(" ")} exited with ${status}`);
}

// A git hook sets GIT_DIR and more. With those, the download below would move the HEAD of the
// repository that started the hook, so git never sees them here.
export const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));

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

// One commit of a repository in an existing empty folder.
export function checkoutCommit(repository, commit, folder) {
  const git = (...args) => run("git", args, folder);
  git("init", "--quiet");
  git("fetch", "--quiet", "--depth", "1", repository, commit);
  git("checkout", "--quiet", "--force", commit);
}

// Download the pinned commit into an empty folder and install its locked dependencies.
// Git checks what it fetches against the commit, and pnpm checks what it downloads against the lockfile.
// pnpm trusts files that are already in `store`, so give it an empty one unless speed matters more.
// No install script runs: neither the type check nor a build needs one.
export function downloadVencord(work, store) {
  const checkout = join(work, "vencord");
  const pnpm = join(work, "pnpm");
  mkdirSync(checkout);
  mkdirSync(pnpm);
  checkoutCommit(vencord.repository, vencord.commit, checkout);
  for (const name of ["package.json", "package-lock.json"]) cpSync(join(tool, name), join(pnpm, name));
  run(process.execPath, [npmCli(), "ci", "--ignore-scripts", "--no-audit", "--no-fund"], pnpm);
  run(process.execPath, [join(pnpm, "node_modules/pnpm/bin/pnpm.mjs"), "install", "--frozen-lockfile", "--ignore-scripts",
    "--store-dir", store], checkout);
  return checkout;
}

// Install one package of this repository's lockfile, without dependencies, into an empty folder.
// npm checks it against the lockfile's hash, also when it comes from npm's own cache.
export function installLocked(name, lockfile, work) {
  const { version, resolved, integrity, dependencies } = JSON.parse(readFileSync(lockfile, "utf8")).packages[`node_modules/${name}`];
  if (!integrity || dependencies) throw new Error(`${name} needs a hash and must have no dependencies`);
  const root = { name: "locked", version: "0.0.0", dependencies: { [name]: version } };
  writeFileSync(join(work, "package.json"), JSON.stringify(root));
  writeFileSync(join(work, "package-lock.json"), JSON.stringify({
    ...root, lockfileVersion: 3, requires: true, packages: { "": root, [`node_modules/${name}`]: { version, resolved, integrity } }
  }));
  run(process.execPath, [npmCli(), "ci", "--ignore-scripts", "--no-audit", "--no-fund"], work);
  return join(work, "node_modules", name);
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
    const checkout = downloadVencord(work, join(cache, "pnpm-store"));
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
