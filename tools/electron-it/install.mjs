// Downloads both pinned Electron builds from the official GitHub release.
// Electron's installer compares each archive with the SHA-256 list inside its npm package,
// and package-lock.json pins that package. npm install scripts are not needed.
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {versions} from "./profiles.mjs";

const env = {...process.env};
// These could swap the release, skip the pinned checksums or install another platform.
for (const key of Object.keys(env)) {
  if (/^(npm_config_)?electron_(?!config_cache$)/i.test(key)) delete env[key];
}
for (const [name, version] of Object.entries(versions)) {
  const dir = join(import.meta.dirname, "node_modules", name);
  const {status} = spawnSync(process.execPath, [join(dir, "install.js")], {env, stdio: "inherit"});
  const installed = status === 0 && readFileSync(join(dir, "dist", "version"), "utf8").trim().replace(/^v/, "");
  if (installed !== version) throw new Error(`Electron ${version} was not installed`);
  console.log(`Electron ${version} installed, checksum verified`);
}
