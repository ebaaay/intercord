// node run.mjs [profile...]   run the checks, all profiles by default
// node run.mjs --faults [profile...]   break the app one way at a time; the named check must notice
import {spawn} from "node:child_process";
import {readFileSync} from "node:fs";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {faults} from "./faults.mjs";
import {profiles, versions} from "./profiles.mjs";
import {problems} from "./verdict.mjs";

const TIMEOUT_MS = 120_000;
const root = import.meta.dirname;
const binary = name => {
  const dir = join(root, "node_modules", name);
  return join(dir, "dist", readFileSync(join(dir, "path.txt"), "utf8"));
};

async function launch(profile, checks, appDir) {
  const dir = await mkdtemp(join(tmpdir(), "electron-it-"));
  const results = join(dir, "results.jsonl");
  await writeFile(results, "");
  const env = {
    ...process.env,
    ELECTRON_IT: JSON.stringify({
      host: profile.host, order: profile.order, checks, results, userData: join(dir, "data")
    })
  };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child = spawn(binary(profile.package), [join(appDir, "main.mjs")], {env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true});
    let log = "";
    child.stderr.on("data", data => log = (log + data).slice(-4000));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    clearTimeout(timer);
    const lines = (await readFile(results, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (code !== 0) lines.push({error: `Electron exited with ${code}\n${log}`});
    return lines;
  } finally {
    await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
  }
}

async function runProfile(name) {
  const profile = profiles[name];
  const lines = await launch(profile, profile.checks, join(root, "app"));
  for (const line of lines.filter(line => line.pass)) console.log(`pass ${name}: ${line.name} (${line.ms} ms)`);
  const found = problems(profile.checks, versions[profile.package], lines);
  for (const problem of found) console.log(`FAIL ${name}: ${problem}`);
  return found.length === 0;
}

// The fault is a one-line change to a copy of the app. The check must fail on its own
// assertion: a crash, a timeout or a missing result is not proof.
async function runFault({check, profile: name, file, from, to}) {
  const profile = profiles[name];
  const dir = await mkdtemp(join(tmpdir(), "electron-it-app-"));
  try {
    await cp(join(root, "app"), dir, {recursive: true});
    const source = await readFile(join(dir, file), "utf8");
    if (source.split(from).length !== 2) throw new Error(`The fault for "${check}" must match ${file} once`);
    await writeFile(join(dir, file), source.replace(from, () => to));
    const lines = await launch(profile, [check], dir);
    const caught = lines.some(line => line.name === check && line.pass === false && line.assertion);
    console.log(caught ? `caught ${name}: ${check}` : `NOT CAUGHT ${name}: ${check} ${JSON.stringify(lines)}`);
    return caught;
  } finally {
    await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
  }
}

const args = process.argv.slice(2);
const proving = args[0] === "--faults";
const names = proving ? args.slice(1) : args;
for (const name of names) if (!Object.hasOwn(profiles, name)) throw new Error("Unknown profile: " + name);
if (!names.length) names.push(...Object.keys(profiles));
let ok = true;
if (proving) {
  // Every check of every profile needs a fault, so a new check cannot arrive unproven.
  for (const check of new Set(Object.values(profiles).flatMap(profile => profile.checks))) {
    if (!faults.some(fault => fault.check === check)) {
      console.log(`NO FAULT for: ${check}`);
      ok = false;
    }
  }
  for (const fault of faults) if (names.includes(fault.profile)) ok = await runFault(fault) && ok;
} else {
  for (const name of names) ok = await runProfile(name) && ok;
}
console.log(ok ? "electron-it passed" : "electron-it failed");
process.exitCode = ok ? 0 : 1;
