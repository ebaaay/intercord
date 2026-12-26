// Type checks every plugin file, including TSX, inside a pinned Vencord checkout.
// Run with `npm run typecheck:plugin`. The first run downloads Vencord and its locked dependencies.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareVencord, vencord } from "./vencord.mjs";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const plugin = resolve(process.argv[2] ?? join(repository, "apps/vencord/plugin"));

// Every file is named, because a glob skips draft.tsx beside draft.ts and an empty match would pass.
function sources() {
  const files = readdirSync(plugin, { recursive: true }).map(file => file.replaceAll("\\", "/")).filter(file => /\.[cm]?tsx?$/.test(file));
  if (!files.length) throw new Error(`No TypeScript files in ${plugin}`);
  return files;
}

// Each run has its own copy, so checks from two worktrees cannot read each other's files.
function check(checkout, files) {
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
      files: files.map(file => `src/userplugins/${name}/${file}`),
      include: ["src/*.d.ts"]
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

const files = sources();
process.exitCode = check(prepareVencord(), files);
if (process.exitCode === 0) console.log(`${files.length} plugin files match Vencord ${vencord.commit.slice(0, 12)}.`);
