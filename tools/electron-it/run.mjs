// node run.mjs [profile...]            run the checks, all profiles by default
// node run.mjs --faults [profile...]   break the app one way at a time; the named check must notice
//   --picker <folder>                  test another picker instead of app/stand-in
//   --visible                          use the real display on Linux or macOS
import {spawn} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {cp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {display} from "./display.mjs";
import {crashes, faults as hostFaults} from "./faults.mjs";
import {alone, profiles, versions} from "./profiles.mjs";
import {partialRun, problems, unproven} from "./verdict.mjs";

const TIMEOUT_MS = 120_000;
const root = import.meta.dirname;
const app = join(root, "app");

const {values: options, positionals: names} = parseArgs({
  allowPositionals: true,
  options: {faults: {type: "boolean"}, visible: {type: "boolean"}, picker: {type: "string", default: join(app, "stand-in")}}
});
const picker = resolve(options.picker);
for (const name of names) if (!Object.hasOwn(profiles, name)) throw new Error("Unknown profile: " + name);
if (!names.length) names.push(...Object.keys(profiles));

// Everything to clean up, also when someone stops the run early.
const children = new Set(), folders = new Set();
const removal = {recursive: true, force: true, maxRetries: 10, retryDelay: 200};
function own(child) {
  children.add(child);
  child.once("close", () => children.delete(child));
}
// Electron's helper processes outlive its main process for a moment and still write to the folder.
// They share a process group on Linux and macOS, so end them together.
const grouped = process.platform !== "win32";
function kill(child) {
  try {
    if (child.grouped) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch (error) {
    // Already gone is fine. Anything else, such as EPERM, must not stop the rest of the cleanup.
    if (error.code !== "ESRCH") console.error(`Could not end process ${child.pid}: ${error.message}`);
  }
}
let stopping = false;
// Holds back the rest of the run while stop() cleans up.
const unlessStopping = () => stopping ? new Promise(() => {}) : undefined;
async function stop() {
  if (stopping) return;
  stopping = true;
  // `close` comes only after every process that shares the output has ended.
  const closed = [...children].map(child => new Promise(resolve => child.once("close", resolve)));
  for (const child of children) kill(child);
  await Promise.race([Promise.all(closed), sleep(5000)]);
  // The folders stay listed, so the exit handler removes anything written to them meanwhile.
  for (const dir of folders) await rm(dir, removal).catch(error => console.error(error.message));
  process.exit(1);
}
async function folder() {
  await unlessStopping();
  // Synchronous, so that no signal can arrive between creating the folder and listing it.
  const dir = mkdtempSync(join(tmpdir(), "electron-it-"));
  folders.add(dir);
  return dir;
}
async function discard(dir) {
  await rm(dir, removal);
  folders.delete(dir);
}
process.on("exit", () => {
  for (const child of children) kill(child);
  for (const dir of folders) {
    try {
      rmSync(dir, removal);
    } catch (error) {
      console.error(`Could not remove ${dir}: ${error.message}`);
    }
  }
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

const screen = await display(process.platform, options.visible, own);

function binary(name) {
  const dir = join(root, "node_modules", name);
  return join(dir, "dist", readFileSync(join(dir, "path.txt"), "utf8"));
}

async function launch(profile, checks, appDir = app, pickerDir = picker) {
  const dir = await folder();
  const results = join(dir, "results.jsonl");
  await writeFile(results, "");
  const {host, order, inPage} = profile;
  const env = {
    ...process.env, ...screen,
    ELECTRON_IT: JSON.stringify({host, order, inPage, checks, results, picker: pickerDir, userData: join(dir, "data")}),
    ELECTRON_RUN_AS_NODE: undefined
  };
  try {
    await unlessStopping();
    const child = spawn(binary(profile.package), [join(appDir, "entry.mjs")], {
      env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: grouped
    });
    child.grouped = grouped;
    own(child);
    let log = "", late = false;
    child.stderr.on("data", data => log = (log + data).slice(-4000));
    const timer = setTimeout(() => {
      late = true;
      kill(child);
    }, TIMEOUT_MS);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    clearTimeout(timer);
    await unlessStopping();
    const lines = (await readFile(results, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (late) lines.push({late, error: "Electron did not finish in time"});
    else if (code !== 0) lines.push({error: `Electron exited with ${code}\n${log}`});
    return lines;
  } finally {
    await discard(dir);
  }
}

async function runProfile(name) {
  const profile = profiles[name];
  const together = profile.checks.filter(check => !alone.has(check));
  const separate = profile.checks.filter(check => alone.has(check)).map(check => [check]);
  let passed = true;
  for (const checks of [together, ...separate]) {
    const lines = await launch(profile, checks);
    for (const line of lines.filter(line => line.pass)) console.log(`pass ${name}: ${line.name} (${line.ms} ms)`);
    const found = problems(checks, versions[profile.package], lines);
    for (const problem of found) console.log(`FAIL ${name}: ${problem}`);
    passed &&= found.length === 0;
  }
  return passed;
}

// Runs a changed copy of the app and the picker.
async function launchChanged(profile, checks, change) {
  const dir = await folder();
  try {
    const copy = {app: join(dir, "app"), picker: join(dir, "picker")};
    await cp(app, copy.app, {recursive: true});
    await cp(picker, copy.picker, {recursive: true});
    await change(copy);
    return await launch(profile, checks, copy.app, copy.picker);
  } finally {
    await discard(dir);
  }
}

// The check must fail on its own assertion: a crash, a timeout or a missing result is not proof.
async function runFault({part, check, file, from, to}, name) {
  const lines = await launchChanged(profiles[name], [check], async copy => {
    const path = join(copy[part], file);
    const source = await readFile(path, "utf8");
    if (source.split(from).length !== 2) throw new Error(`The fault for "${check}" must match ${file} once`);
    await writeFile(path, source.replace(from, () => to));
  });
  const caught = lines.some(line => line.name === check && line.pass === false && line.assertion);
  console.log(caught ? `caught ${name}: ${check}` : `NOT CAUGHT ${name}: ${check} ${JSON.stringify(lines)}`);
  return caught;
}

async function runCrash({name, code, expect}) {
  const lines = await launchChanged(profiles[names[0]], [], async copy => {
    const path = join(copy.app, "main.mjs");
    await writeFile(path, await readFile(path, "utf8") + code + "\n");
  });
  // `late` means that something, such as an error dialog, kept Electron open.
  const caught = lines.some(line => line.error?.includes(expect)) && !lines.some(line => line.late || line.done);
  console.log(caught ? `caught: ${name}` : `NOT CAUGHT: ${name} ${JSON.stringify(lines)}`);
  return caught;
}

let ok = true;
if (options.faults) {
  const {faults: pickerFaults} = await import(pathToFileURL(join(picker, "faults.mjs")).href);
  const faults = [
    ...hostFaults.map(fault => ({...fault, part: "app"})), ...pickerFaults.map(fault => ({...fault, part: "picker"}))
  ];
  // Every check of every profile needs a fault, so a new one cannot arrive unproven.
  for (const problem of unproven(profiles, faults)) {
    console.log("NO FAULT for " + problem);
    ok = false;
  }
  for (const crash of crashes) ok = await runCrash(crash) && ok;
  for (const name of names) {
    for (const fault of faults) if (fault.profiles.includes(name)) ok = await runFault(fault, name) && ok;
  }
} else {
  for (const name of names) ok = await runProfile(name) && ok;
}
console.log("Not covered: system audio, real devices, operating system prompts, real Discord and Vesktop. See README.md.");
console.log(ok ? "electron-it passed" : "electron-it failed");
const partial = partialRun(names, Object.keys(profiles), options.faults);
if (partial) console.log(partial);
process.exit(ok ? 0 : 1);
