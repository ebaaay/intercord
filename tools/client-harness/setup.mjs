// Downloads the pinned Vencord and Chromium and compiles the gateway. Safe to repeat.
import {existsSync} from "node:fs";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {cache, checkout, harness, repository, vencord} from "./lib/config.mjs";
import {run} from "./lib/exec.mjs";

async function prepareVencord() {
  const marker = join(checkout, ".git/intercord-ready");
  if (existsSync(marker)) return;
  await mkdir(checkout, {recursive: true});
  const git = (...args) => run("git", args, {cwd: checkout});
  await git("init", "--quiet");
  // Vencord's build reads the remote's address. Adding it twice after an interrupted setup would fail.
  await git("config", "remote.origin.url", vencord.repository);
  await git("fetch", "--quiet", "--depth", "1", "origin", vencord.commit);
  await git("checkout", "--quiet", "--force", vencord.commit);
  // Dependencies only provide files to the bundler. None of their install scripts run.
  await run(process.execPath, [join(harness, "node_modules/pnpm/bin/pnpm.mjs"), "install", "--frozen-lockfile", "--ignore-scripts", "--store-dir", join(cache, "pnpm-store")],
    {cwd: checkout});
  await writeFile(marker, "");
}

async function prepareGateway() {
  const options = {cwd: repository, env: {...process.env, MIX_ENV: "prod", INTERCORD_ORIGIN: "https://intercord.test"}};
  await run("mix", ["deps.get", "--check-locked"], options);
  await run("mix", ["compile"], options);
}

await mkdir(cache, {recursive: true});
await Promise.all([
  prepareVencord(),
  prepareGateway(),
  run(process.execPath, [join(harness, "node_modules/playwright-core/cli.js"), "install", "--only-shell", "chromium"])
]);
