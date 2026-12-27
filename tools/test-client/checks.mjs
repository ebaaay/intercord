// What build.mjs must be sure of before it writes anything.
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

// What Vesktop loads from its Vencord folder. Only the first runs outside Discord's page.
const main = "vencordDesktopMain.js";
export const files = [main, "vencordDesktopPreload.js", "vencordDesktopRenderer.js", "vencordDesktopRenderer.css"];

// A share can lead back to the repository under a name that nothing here can compare.
// \\?\D:\ is a local path. \\?\UNC\ is a share.
export function isNetworkPath(path) {
  return /^\\\\(?![?.]\\)/.test(path) || /^\\\\[?.]\\UNC\\/i.test(path);
}

// A folder that does not exist yet, outside the repository under any name it may have.
export function newFolder(path, repository) {
  // npm runs in the repository's root, so a relative path would never mean what it says.
  if (!isAbsolute(path)) throw new Error("Give the absolute path of the new folder");
  const local = folder => {
    if (process.platform === "win32" && isNetworkPath(folder)) throw new Error("Choose a folder on a local drive");
    return folder;
  };
  // Before and after following links, because a link can lead to a share.
  const parent = local(realpathSync.native(dirname(local(resolve(path)))));
  const folder = join(parent, basename(resolve(path)));
  if (existsSync(folder)) throw new Error("Name a new folder. Nothing is overwritten.");
  const identity = directory => {
    const { dev, ino } = statSync(directory, { bigint: true });
    return dev + ":" + ino;
  };
  const inside = identity(repository);
  for (let above = parent; ; above = dirname(above)) {
    if (identity(above) === inside) throw new Error("Choose a folder outside the repository");
    if (above === dirname(above)) return folder;
  }
}

// An ordinary build of the same commit has no service, and everything that runs
// in Discord's page is the same in both. The main file cannot be compared as a
// whole, because one more value changes the short names in it. Returns the sums
// of the files that passed, and only those are written.
export function checkedSums(origin, { ordinary, test }) {
  if (ordinary.get(main).includes(origin)) throw new Error("The ordinary build names the sign-in service");
  if (test.get(main).split(JSON.stringify(origin)).length !== 2) throw new Error("The test build does not name the sign-in service exactly once");
  const sha256 = {};
  for (const name of files) {
    const text = test.get(name);
    if (name !== main && ordinary.get(name) !== text) throw new Error(`${name} differs from an ordinary build`);
    if (name.endsWith(".js") && !text.includes("\n// Updater Disabled: true\n")) throw new Error(`${name} could be replaced by Vencord's updater`);
    sha256[name] = createHash("sha256").update(text).digest("hex");
  }
  return sha256;
}

// Everything that differs from the commit. The whole plugin folder is copied into the build, so
// there it also lists files that an ignore rule hides, and files git was told not to compare.
export function uncommitted(git, sources, plugin) {
  const lines = (...args) => git(...args).split("\n").filter(Boolean);
  return [
    ...lines("status", "--porcelain", "--untracked-files=all", "--", ...sources),
    ...lines("ls-files", "--others", "--ignored", "--exclude-standard", "--", plugin).map(path => "hidden by an ignore rule: " + path),
    ...lines("ls-files", "-v", "--", ...sources).filter(line => !line.startsWith("H ")).map(line => "not compared by git: " + line.slice(2))
  ];
}
