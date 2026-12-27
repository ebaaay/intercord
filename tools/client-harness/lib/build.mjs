import {existsSync} from "node:fs";
import {cp, mkdir, rename, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {buildDirectory, checkout} from "./config.mjs";
import {run} from "./exec.mjs";

// Vencord Web takes its one operator from webHost.ts, which builders edit. Read it from the page
// instead, so that one bundle covers both transports. Every other plugin file is copied unchanged.
const webHost = 'export const webHost: string = (globalThis as any).__intercordWebHost ?? "";\n';

export async function build(plugin) {
  const output = buildDirectory(plugin);
  if (existsSync(output)) return output;
  const staged = join(checkout, "src/userplugins/intercord");
  await rm(staged, {recursive: true, force: true});
  await cp(plugin, staged, {recursive: true});
  await writeFile(join(staged, "webHost.ts"), webHost);
  // A development build has Vencord's lazy chunk loader, which the drift check needs.
  await run(process.execPath, ["scripts/build/buildWeb.mjs", "--standalone", "--dev", "--skip-extension"],
    {cwd: checkout, stdio: ["ignore", "ignore", "inherit"]});
  const partial = output + ".partial";
  await rm(partial, {recursive: true, force: true});
  await mkdir(partial, {recursive: true});
  for (const name of ["browser.js", "browser.css"]) await cp(join(checkout, "dist", name), join(partial, name));
  await rename(partial, output);
  return output;
}
