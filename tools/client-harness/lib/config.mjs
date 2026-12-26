import {createHash} from "node:crypto";
import {readFileSync, readdirSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

// Vencord is pinned here. playwright-core pins Chromium through its version in package-lock.json.
export const vencord = {
  repository: "https://github.com/Vendicated/Vencord",
  commit: "39263b01c71bc93d0c31dab5df4d28dfc99f29aa"
};

export const harness = fileURLToPath(new URL("..", import.meta.url));
export const repository = resolve(harness, "../..");
// Outside the repository, so downloads cannot be committed or linted. Not under node_modules, where
// esbuild ignores the path aliases Vencord's build needs.
const userCache = process.env.XDG_CACHE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA) || join(homedir(), ".cache");
export const cache = resolve(process.env.INTERCORD_HARNESS_CACHE || join(userCache, "intercord-client-harness"));
export const checkout = join(cache, "vencord-" + vencord.commit.slice(0, 12));
export const results = join(cache, "results");
export const pluginDirectory = join(repository, "apps/vencord/plugin");

process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(cache, "browsers");

export function pluginHash(plugin) {
  const hash = createHash("sha256");
  for (const name of readdirSync(plugin).sort()) hash.update(name + "\0").update(readFileSync(join(plugin, name))).update("\0");
  return hash.digest("hex");
}

// Named after everything that decides its content, so a run cannot test a stale build.
export function buildDirectory(plugin, {commit = vencord.commit, builder = readFileSync(join(harness, "lib/build.mjs"))} = {}) {
  const hash = createHash("sha256").update(pluginHash(plugin)).update(commit).update(builder);
  return join(cache, "builds", hash.digest("hex").slice(0, 16));
}
