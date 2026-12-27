// Builds the plugin for Vesktop with a sign-in service, for a live test only:
//   npm run build:test-client -- https://sign-in.example /absolute/path/of/a/new-folder
// The address goes into a copy. The repository keeps none, and the script
// refuses to run if that ever changes. It installs nothing.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { httpsOrigin } from "../../apps/vencord/plugin/protocol.ts";
import { downloadVencord, gitEnv, installLocked, vencord } from "../plugin-types/vencord.mjs";
import { checkedSums, files, newFolder, uncommitted } from "./checks.mjs";

const repository = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const plugin = join(repository, "apps/vencord/plugin");
const unset = "export const signInOrigin: string | undefined = undefined;";
function run(command, args, options) {
  const { status, error, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} failed:\n${stdout}${stderr}`);
  return stdout.trim();
}

// Only committed files, so that the noted commit describes the build.
function committedPlugin() {
  const sources = ["apps/vencord", "package-lock.json", "tools/plugin-types", "tools/test-client"];
  const git = (...args) => run("git", args, { cwd: repository, env: gitEnv() });
  const changed = uncommitted(git, sources, "apps/vencord/plugin");
  if (changed.length) throw new Error(`Commit, undo or remove these first:\n${changed.join("\n")}`);
  const source = readFileSync(join(plugin, "signInOrigin.ts"), "utf8");
  if (source.split(unset).length !== 2) throw new Error("The repository must not set a sign-in service");
  const [commit, time] = git("log", "-1", "--format=%H %ct").split(" ");
  return { source, commit, time };
}

function build(origin, { source, time }) {
  const work = mkdtempSync(join(tmpdir(), "intercord-build-"));
  try {
    const checkout = downloadVencord(work, join(work, "store"));
    const locked = join(work, "locked");
    mkdirSync(locked);
    const ws = installLocked("ws", join(repository, "package-lock.json"), locked);
    const copy = join(checkout, "src/userplugins/intercord");
    cpSync(plugin, copy, { recursive: true });
    cpSync(ws, join(copy, "node_modules/ws"), { recursive: true });
    const bundle = text => {
      writeFileSync(join(copy, "signInOrigin.ts"), text);
      rmSync(join(checkout, "dist"), { recursive: true, force: true });
      // Vencord's own updater would replace the test build with a release.
      run(process.execPath, ["--require=./scripts/suppressExperimentalWarnings.js", "scripts/build/build.mjs", "--standalone", "--disable-updater"], {
        cwd: checkout, env: { ...process.env, VENCORD_HASH: vencord.commit.slice(0, 8), VENCORD_REMOTE: "Vendicated/Vencord", SOURCE_DATE_EPOCH: time }
      });
      return new Map(files.map(name => [name, readFileSync(join(checkout, "dist", name), "utf8")]));
    };
    return { ordinary: bundle(source), test: bundle(source.replace(unset, `export const signInOrigin: string | undefined = ${JSON.stringify(origin)};`)) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const [, , address, path, ...extra] = process.argv;
if (!address || !path || extra.length) throw new Error("Usage: npm run build:test-client -- <https origin> <new folder>");
const origin = httpsOrigin(address);
const folder = newFolder(path, repository);
const committed = committedPlugin();
const built = build(origin, committed);
const sha256 = checkedSums(origin, built);

mkdirSync(folder);
for (const name of Object.keys(sha256)) writeFileSync(join(folder, name), built.test.get(name), { flag: "wx" });
// Vesktop expects a package file in its Vencord folder.
writeFileSync(join(folder, "package.json"), "{}\n", { flag: "wx" });
writeFileSync(join(folder, "build.json"), JSON.stringify({ signInOrigin: origin, commit: committed.commit, vencord: vencord.commit, sha256 }, null, 2) + "\n", { flag: "wx" });
console.log(`Test build of ${committed.commit.slice(0, 12)} for ${origin} in ${folder}. Nothing was installed.`);
