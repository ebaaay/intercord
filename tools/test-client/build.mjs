// Builds the plugin for Vesktop with a sign-in service, for a live test only:
//   npm run build:test-client -- https://sign-in.example path/to/new-folder
// The address goes into a copy. The repository keeps none, and the script
// refuses to run if that ever changes. It installs nothing.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { httpsOrigin } from "../../apps/vencord/plugin/protocol.ts";
import { prepareVencord, vencord } from "../plugin-types/vencord.mjs";

const repository = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const plugin = join(repository, "apps/vencord/plugin");
const unset = "export const signInOrigin: string | undefined = undefined;";
// What Vesktop loads from its Vencord folder. Only the first runs outside Discord's page.
const main = "vencordDesktopMain.js";
const files = [main, "vencordDesktopPreload.js", "vencordDesktopRenderer.js", "vencordDesktopRenderer.css"];

function run(command, args, options) {
  const { status, error, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} failed:\n${stdout}${stderr}`);
  return stdout.trim();
}

function outputFolder(path) {
  const parent = realpathSync(dirname(resolve(path)));
  const folder = join(parent, basename(resolve(path)));
  if (existsSync(folder)) throw new Error("Name a new folder. Nothing is overwritten.");
  const inside = relative(repository, folder);
  if (inside === "" || !inside.startsWith("..") && !isAbsolute(inside)) throw new Error("Choose a folder outside the repository");
  return folder;
}

// The committed plugin only, so that the noted commit describes the build.
function committedPlugin() {
  if (run("git", ["status", "--porcelain", "--", "apps/vencord"], { cwd: repository })) throw new Error("Commit or undo the changes in apps/vencord first");
  const source = readFileSync(join(plugin, "signInOrigin.ts"), "utf8");
  if (source.split(unset).length !== 2) throw new Error("The repository must not set a sign-in service");
  const [commit, time] = run("git", ["log", "-1", "--format=%H %ct"], { cwd: repository }).split(" ");
  return { source, commit, time };
}

function build(origin, { source, time }) {
  const checkout = prepareVencord();
  const work = mkdtempSync(join(dirname(checkout), "build-"));
  const modules = join(work, "node_modules");
  try {
    cpSync(checkout, work, { recursive: true, filter: path => !["node_modules", "dist", ".git", "userplugins"].includes(basename(path)) });
    symlinkSync(join(checkout, "node_modules"), modules, "junction");
    const copy = join(work, "src/userplugins/intercord");
    cpSync(plugin, copy, { recursive: true });
    cpSync(join(repository, "node_modules/ws"), join(copy, "node_modules/ws"), { recursive: true });
    const bundle = text => {
      writeFileSync(join(copy, "signInOrigin.ts"), text);
      rmSync(join(work, "dist"), { recursive: true, force: true });
      // Vencord's own updater would replace the test build with a release.
      run(process.execPath, ["--require=./scripts/suppressExperimentalWarnings.js", "scripts/build/build.mjs", "--standalone", "--disable-updater"], {
        cwd: work, env: { ...process.env, VENCORD_HASH: vencord.commit.slice(0, 8), VENCORD_REMOTE: "Vendicated/Vencord", SOURCE_DATE_EPOCH: time }
      });
      return new Map(files.map(name => [name, readFileSync(join(work, "dist", name), "utf8")]));
    };
    return { ordinary: bundle(source), test: bundle(source.replace(unset, `export const signInOrigin: string | undefined = ${JSON.stringify(origin)};`)) };
  } finally {
    // Remove the link itself first, never what it points to.
    if (existsSync(modules)) unlinkSync(modules);
    rmSync(work, { recursive: true, force: true });
  }
}

// An ordinary build of the same commit has no service, and everything that runs
// in Discord's page is the same in both. The main file cannot be compared as a
// whole, because one more value changes the short names in it.
function check(origin, { ordinary, test }) {
  if (ordinary.get(main).includes(origin)) throw new Error("The ordinary build names the sign-in service");
  if (test.get(main).split(JSON.stringify(origin)).length !== 2) throw new Error("The test build does not name the sign-in service exactly once");
  for (const name of files) {
    if (name !== main && ordinary.get(name) !== test.get(name)) throw new Error(`${name} differs from an ordinary build`);
  }
}

const [, , address, path, ...extra] = process.argv;
if (!address || !path || extra.length) throw new Error("Usage: npm run build:test-client -- <https origin> <new folder>");
const origin = httpsOrigin(address);
const folder = outputFolder(path);
const committed = committedPlugin();
const built = build(origin, committed);
check(origin, built);

mkdirSync(folder);
const sha256 = {};
for (const [name, text] of built.test) {
  writeFileSync(join(folder, name), text, { flag: "wx" });
  sha256[name] = createHash("sha256").update(text).digest("hex");
}
// Vesktop expects a package file in its Vencord folder.
writeFileSync(join(folder, "package.json"), "{}\n", { flag: "wx" });
writeFileSync(join(folder, "build.json"), JSON.stringify({ signInOrigin: origin, commit: committed.commit, vencord: vencord.commit, sha256 }, null, 2) + "\n", { flag: "wx" });
console.log(`Test build of ${committed.commit.slice(0, 12)} for ${origin} in ${folder}. Nothing was installed.`);
