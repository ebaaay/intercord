// Downloads both pinned Electron builds from the official GitHub release.
// Electron's installer compares each archive with the SHA-256 list inside its npm package,
// and package-lock.json pins that package. npm install scripts are not needed.
import {spawnSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {versions} from "./profiles.mjs";

const env = {...process.env};
// These could swap the release, skip the pinned checksums or install another platform.
for (const key of Object.keys(env)) {
  if (/^(npm_config_)?electron_(?!config_cache$)|^npm_config_(platform|arch)$/i.test(key)) delete env[key];
}
for (const [name, version] of Object.entries(versions)) {
  const dir = join(import.meta.dirname, "node_modules", name);
  const file = join(dir, "dist", "version");
  const installed = () => existsSync(file) ? readFileSync(file, "utf8").trim().replace(/^v/, "") : undefined;
  // The installer skips the download, and so the checksum, for a build it already unpacked.
  const reused = installed() === version && existsSync(join(dir, "path.txt"));
  const {status} = spawnSync(process.execPath, [join(dir, "install.js")], {env, stdio: "inherit"});
  if (status !== 0 || installed() !== version) throw new Error(`Electron ${version} was not installed`);
  console.log(`Electron ${version} ${reused ? "was already installed; its checksum was not checked again" : "installed, checksum verified"}`);
}
