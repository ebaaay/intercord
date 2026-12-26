// node run.mjs [--plugin DIR] [--only NAME[,NAME]] [--jobs N]
import {appendFile, mkdir, rm, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {parseArgs} from "node:util";
import {loadTransport} from "./lib/bridge.mjs";
import {build as buildPlugin} from "./lib/build.mjs";
import {cache, pluginDirectory, pluginHash, repository, results, vencord} from "./lib/config.mjs";
import {checkDrift} from "./lib/drift.mjs";
import {capture, compileGateway} from "./lib/exec.mjs";
import {failUnlessFinished} from "./lib/finish.mjs";
import {checkGuard} from "./lib/guard.mjs";
import {withLimit} from "./lib/limit.mjs";
import {Assets} from "./lib/network.mjs";
import {loadScenarios, runScenario, verdict, versions} from "./lib/scenarios.mjs";
import {launch} from "./lib/session.mjs";
import {required} from "./scenarios/index.mjs";

// A scenario that ends the process must not look like a pass.
const finish = failUnlessFinished(process);
const {values} = parseArgs({options: {
  plugin: {type: "string", default: pluginDirectory}, only: {type: "string"}, jobs: {type: "string", default: "3"}
}});
const started = Date.now();
const plugin = resolve(values.plugin);
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive number");
const all = ["patch-drift", "network-guard", ...required];
const only = values.only?.split(",");
const unknown = only?.filter(name => !all.includes(name)) ?? [];
if (unknown.length) throw new Error("Unknown scenario " + unknown.join(", "));

const scenarios = await loadScenarios(new URL("scenarios/", import.meta.url), required);
await rm(results, {recursive: true, force: true});
await mkdir(results, {recursive: true});
const browser = await launch();
const pinned = await versions(browser.version());
await browser.close();
const [build, transport] = await Promise.all([buildPlugin(plugin), loadTransport(plugin), compileGateway()]);
const git = (...args) => capture("git", args, {cwd: repository});
const [commit, changes] = await Promise.all([git("rev-parse", "HEAD"), git("status", "--porcelain")]);
const shared = {assets: new Assets(join(cache, "assets")), build, transport};

// A check that hangs or throws must not leave its browser or listener open.
async function limited(check) {
  const sessions = [];
  try {
    return await withLimit(check({...shared, onSession: session => sessions.push(session)}));
  } finally {
    await Promise.all(sessions.map(session => session.close()));
  }
}

async function drift() {
  const begun = Date.now();
  const outcome = {name: "patch-drift", title: "Every patch matches one Discord module and applies"};
  try {
    const {modules, patches, violations, problems} = await limited(checkDrift);
    outcome.title += ` (${patches.length} patches, ${modules} modules)`;
    outcome.problems = [...problems, ...new Set(violations.map(text => "Unexpected network use: " + text))];
  } catch (error) {
    outcome.problems = [error.message];
  }
  return {...outcome, passed: !outcome.problems.length, seconds: (Date.now() - begun) / 1000};
}

async function guard() {
  const begun = Date.now();
  const problems = await limited(checkGuard).catch(error => [error.message]);
  return {name: "network-guard", title: "Every way out of the page is blocked and recorded", problems, passed: !problems.length, seconds: (Date.now() - begun) / 1000};
}

// The drift check needs the most memory and time, so it starts first.
const queue = [["patch-drift", drift], ["network-guard", guard], ...scenarios.map(scenario => [scenario.name, () => runScenario(scenario, shared)])]
  .filter(([name]) => !only || only.includes(name)).map(([, task]) => task);
const outcomes = [];
async function worker() {
  for (let task = queue.shift(); task; task = queue.shift()) {
    const outcome = await task();
    outcomes.push(outcome);
    console.log(`${outcome.passed ? "PASS" : "FAIL"} ${outcome.name} (${outcome.seconds.toFixed(1)} s) ${outcome.title}`);
    for (const problem of outcome.problems) console.log("     " + problem.replaceAll("\n", "\n     "));
  }
}
await Promise.all(Array.from({length: jobs}, worker));

const {missing, passed} = verdict(all, outcomes);
const failed = outcomes.filter(outcome => !outcome.passed).length;
const seconds = (Date.now() - started) / 1000;
const tested = {
  plugin: pluginHash(plugin), commit, uncommittedChanges: changes !== "", discordBuild: shared.assets.discordBuild ?? null, vencord, ...pinned
};
const summary = `${outcomes.length - failed} passed, ${failed} failed, ${missing.length} not run in ${seconds.toFixed(0)} s. ` +
  `Discord build ${tested.discordBuild}, plugin ${tested.plugin.slice(0, 12)}, commit ${commit.slice(0, 12)}${changes ? " with changes" : ""}, ` +
  `Vencord ${vencord.commit.slice(0, 12)}, Chromium ${pinned.chromium}, ${shared.assets.requests.length} files from Discord.`;
console.log("\n" + summary);
if (missing.length) console.log("Not run, so this is not a pass: " + missing.join(", "));
await writeFile(join(results, "results.json"), JSON.stringify({passed, missing, seconds, ...tested, outcomes}, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = text => text.replaceAll("|", "\\|").replace(/\s+/g, " ").slice(0, 600);
  const rows = outcomes.map(outcome => `| ${outcome.name} | ${outcome.passed ? "pass" : "FAIL"} | ${cell(outcome.problems.join(" "))} |`);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, ["## Client harness", "", "| Scenario | Result | Problems |", "| --- | --- | --- |", ...rows, "", summary, ""].join("\n"));
}
finish(passed);
