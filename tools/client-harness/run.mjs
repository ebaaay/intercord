// node run.mjs [--client web|vesktop|member] [--plugin DIR] [--only NAME[,NAME]] [--jobs N] [--diagnostics] [--channel stable|ptb|canary]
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
import {startOperator} from "./lib/operator.mjs";
import {launch} from "./lib/session.mjs";
import {buildVesktop, checkFence, openVesktop, prepareVesktop, realBridge, vesktop} from "./lib/vesktop.mjs";
import {diagnostics, required} from "./scenarios/index.mjs";
import {leftOut, own, shared as sharedWithVesktop} from "./vesktop/index.mjs";

// A scenario that ends the process must not look like a pass.
const finish = failUnlessFinished(process);
const {values} = parseArgs({options: {
  client: {type: "string", default: "web"}, plugin: {type: "string", default: pluginDirectory}, only: {type: "string"}, jobs: {type: "string", default: "3"},
  diagnostics: {type: "boolean"}, channel: {type: "string", default: "stable"}
}});
const started = Date.now();
const plugin = resolve(values.plugin);
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive number");
if (!["web", "vesktop", "member"].includes(values.client)) throw new Error("--client must be web, vesktop or member");
if (!["stable", "ptb", "canary"].includes(values.channel)) throw new Error("--channel must be stable, ptb or canary");
const member = values.client === "member";
const inVesktop = values.client !== "web";
const memberScenarios = ["member-channels", "member-actions", "member-reactions", "member-pins", "member-mentions", "member-polls", "member-admin", "member-reads", "member-alerts", "member-typing", "member-search", "keyboard-only", "member-moderation", "member-automod", "member-audit-log",
  "member-admin-catalog", "member-roles", "member-role-management", "member-forum", "member-ownership", "member-icon", "member-media", "discord-return", "accessibility"];
const only = values.only?.split(",");
const regular = member ? memberScenarios : inVesktop ? ["vesktop-fence", ...sharedWithVesktop, ...own] : ["patch-drift", "network-guard", ...required];
const extra = member ? [] : diagnostics;
const all = [...regular, ...extra.filter(name => values.diagnostics || only?.includes(name))];
const unknown = only?.filter(name => !all.includes(name)) ?? [];
if (unknown.length) throw new Error("Unknown scenario " + unknown.join(", "));

const scenarios = member ? await Promise.all(all.map(async name => ({name, hosts: ["intercord.test"], ...await import(`./member/${name}.mjs`)})))
  : (await Promise.all([
  loadScenarios(new URL("scenarios/", import.meta.url), [...required, ...diagnostics]), loadScenarios(new URL("vesktop/", import.meta.url), own)
])).flat().filter(({name}) => all.includes(name));
await rm(results, {recursive: true, force: true});
await mkdir(results, {recursive: true});
async function chromium() {
  const browser = await launch();
  const version = browser.version();
  await browser.close();
  return version;
}
if (inVesktop) await prepareVesktop();
const pinned = inVesktop ? {...await versions(), vesktop: vesktop.version} : await versions(await chromium());
const [build, transport] = await Promise.all([inVesktop ? buildVesktop(plugin, member) : buildPlugin(plugin),
  member ? undefined : loadTransport(plugin), compileGateway(member ? "dev" : "prod")]);
const git = (...args) => capture("git", args, {cwd: repository});
const [commit, changes] = await Promise.all([git("rev-parse", "HEAD"), git("status", "--porcelain")]);
const shared = {assets: new Assets(join(cache, "assets"), values.channel), build, transport, ...inVesktop && {desktop: openVesktop, createBridge: realBridge}};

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

async function fence() {
  const begun = Date.now();
  const problems = [];
  const operator = await startOperator("intercord.test");
  try {
    problems.push(...await limited(options => checkFence({...options, operators: [operator]})));
  } catch (error) {
    problems.push(error.message);
  }
  await operator.stop();
  return {name: "vesktop-fence", title: "Vesktop and its native code reach only the harness", problems, passed: !problems.length, seconds: (Date.now() - begun) / 1000};
}

// The drift check needs the most memory and time, so it starts first.
const checks = member ? [] : inVesktop ? [["vesktop-fence", fence]] : [["patch-drift", drift], ["network-guard", guard]];
const queue = [...checks, ...scenarios.map(scenario => [scenario.name, () => runScenario(scenario, shared)])]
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

const {missing, passed: complete} = verdict(all, outcomes);
const passed = complete && !only;
const failed = outcomes.filter(outcome => !outcome.passed).length;
const omittedDiagnostics = extra.filter(name => !outcomes.some(outcome => outcome.name === name));
const seconds = (Date.now() - started) / 1000;
const tested = {
  channel: values.channel, plugin: pluginHash(plugin), commit, uncommittedChanges: changes !== "", discordBuild: shared.assets.discordBuild ?? null, vencord, ...pinned
};
const summary = `${outcomes.length - failed} passed, ${failed} failed, ${missing.length} not run in ${seconds.toFixed(0)} s. ` +
  `Discord ${values.channel} build ${tested.discordBuild}, plugin ${tested.plugin.slice(0, 12)}, commit ${commit.slice(0, 12)}${changes ? " with changes" : ""}, ` +
  `Vencord ${vencord.commit.slice(0, 12)}, ${inVesktop ? "Vesktop " + pinned.vesktop : "Chromium " + pinned.chromium}, ${shared.assets.requests.length} files from Discord.`;
console.log("\n" + summary);
if (inVesktop && !member) for (const [name, reason] of Object.entries(leftOut)) console.log(`Left out in Vesktop: ${name}, because ${reason}.`);
for (const name of omittedDiagnostics) console.log(`Diagnostic left out: ${name}`);
if (missing.length) console.log("Not run, so this is not a pass: " + missing.join(", "));
await writeFile(join(results, "results.json"), JSON.stringify({passed, missing, omittedDiagnostics, seconds, ...tested, outcomes}, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = text => text.replaceAll("|", "\\|").replace(/\s+/g, " ").slice(0, 600);
  const rows = outcomes.map(outcome => `| ${outcome.name} | ${outcome.passed ? "pass" : "FAIL"} | ${cell(outcome.problems.join(" "))} |`);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [`## Client harness, ${values.client}`, "", "| Scenario | Result | Problems |", "| --- | --- | --- |", ...rows, ...omittedDiagnostics.map(name => `| ${name} | diagnostic left out | |`), "", summary, ""].join("\n"));
}
finish(passed);
