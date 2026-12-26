// Type checks every plugin file, including TSX, inside a pinned Vencord checkout.
// Run with `npm run typecheck:plugin`. The first run downloads Vencord and its locked dependencies.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const vencord = {
  repository: "https://github.com/Vendicated/Vencord",
  commit: "39263b01c71bc93d0c31dab5df4d28dfc99f29aa"
};

const tool = fileURLToPath(new URL(".", import.meta.url));
const repository = resolve(tool, "../..");
const plugin = resolve(process.argv[2] ?? join(repository, "apps/vencord/plugin"));
// Outside the repository, so the download cannot be committed or linted.
const userCache = process.env.XDG_CACHE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA) || join(homedir(), ".cache");
const cache = resolve(process.env.INTERCORD_TYPES_CACHE || join(userCache, "intercord-plugin-types"));
const checkout = join(cache, "vencord-" + vencord.commit.slice(0, 12));

function run(command, args, cwd) {
  const { status, error } = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} ${args.join(" ")} exited with ${status}`);
}

function prepareVencord() {
  const marker = join(checkout, ".git/intercord-ready");
  if (existsSync(marker)) return;
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Use `npm run typecheck:plugin` for the first run");
  mkdirSync(checkout, { recursive: true });
  const git = (...args) => run("git", args, checkout);
  git("init", "--quiet");
  git("fetch", "--quiet", "--depth", "1", vencord.repository, vencord.commit);
  git("checkout", "--quiet", "--force", vencord.commit);
  // The check only reads type declarations, so no install script has to run.
  run(process.execPath, [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], tool);
  run(process.execPath, [join(tool, "node_modules/pnpm/bin/pnpm.mjs"), "install", "--frozen-lockfile", "--ignore-scripts",
    "--store-dir", join(cache, "pnpm-store")], checkout);
  writeFileSync(marker, "");
}

// Each run has its own copy, so checks from two worktrees cannot read each other's files.
function check() {
  const userplugins = join(checkout, "src/userplugins");
  mkdirSync(userplugins, { recursive: true });
  const copy = mkdtempSync(join(userplugins, "intercord-"));
  const name = basename(copy);
  const config = join(checkout, `tsconfig.${name}.json`);
  try {
    cpSync(plugin, copy, { recursive: true });
    // Builders add ws to Vencord themselves. Its types come from this repository's lockfile.
    cpSync(join(repository, "node_modules/@types/ws"), join(copy, "node_modules/@types/ws"), { recursive: true });
    writeFileSync(config, JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: { noEmit: true, allowImportingTsExtensions: true },
      include: [`src/userplugins/${name}/*`, "src/*.d.ts"]
    }));
    const { status, error, stdout, stderr } = spawnSync(process.execPath,
      [join(checkout, "node_modules/typescript/bin/tsc"), "--project", config, "--pretty", "false"],
      { cwd: checkout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (error) throw error;
    process.stdout.write(stdout.replaceAll(`src/userplugins/${name}/`, "apps/vencord/plugin/"));
    process.stderr.write(stderr);
    return status ?? 1;
  } finally {
    rmSync(copy, { recursive: true, force: true });
    rmSync(config, { force: true });
  }
}

prepareVencord();
process.exitCode = check();
if (process.exitCode === 0) console.log(`Plugin types match Vencord ${vencord.commit.slice(0, 12)}.`);
