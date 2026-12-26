import {readdirSync} from "node:fs";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {stripVTControlCharacters} from "node:util";
import {createBridge} from "./bridge.mjs";
import {Client} from "./client.mjs";
import {results} from "./config.mjs";
import {diagnose} from "./diagnose.mjs";
import {findLeaks, operatorData} from "./leaks.mjs";
import {startOperator} from "./operator.mjs";
import {openDiscord} from "./session.mjs";

export async function loadScenarios(directory, required) {
  const files = readdirSync(directory).filter(name => name.endsWith(".mjs") && name !== "index.mjs").map(name => name.slice(0, -4));
  const problems = [
    ...required.filter(name => !files.includes(name)).map(name => name + " has no file"),
    ...files.filter(name => !required.includes(name)).map(name => name + " is not in scenarios/index.mjs"),
    ...required.filter((name, index) => required.indexOf(name) !== index).map(name => name + " is listed twice")
  ];
  if (!required.length) problems.push("no scenario is listed");
  if (problems.length) throw new Error("Incomplete scenario list: " + problems.join("; "));
  return Promise.all(required.map(async name => {
    const module = await import(new URL(name + ".mjs", directory));
    if (typeof module.run !== "function" || !module.title) throw new Error(name + " must export title and run");
    return {name, hosts: ["intercord.test"], ...module};
  }));
}

// Every name must have a result, and every result must be a pass. There is no skipped state.
export function verdict(required, outcomes) {
  const missing = required.filter(name => !outcomes.some(outcome => outcome.name === name));
  return {missing, passed: !missing.length && outcomes.every(outcome => outcome.passed === true)};
}

const limit = 180_000;

// A scenario that hangs is abandoned here. The browser is closed right after, which ends its waits.
export async function withLimit(work, milliseconds = limit) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The scenario did not finish in ${milliseconds / 1000} seconds`)), milliseconds);
  });
  work.catch(() => {});
  try {
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runScenario(scenario, {assets, build, transport}) {
  const started = Date.now();
  const sessions = [];
  const stops = [];
  const problems = [];
  let client;
  let operators = [];
  try {
    const starting = scenario.hosts.map(startOperator);
    const settled = await Promise.allSettled(starting);
    operators = settled.filter(({status}) => status === "fulfilled").map(({value}) => value);
    stops.push(...operators.map(operator => () => operator.stop()));
    const failed = settled.find(({status}) => status === "rejected");
    if (failed) throw failed.reason;

    const bridge = createBridge(transport, operators);
    stops.unshift(() => bridge.stop());
    const open = async options => {
      const session = await openDiscord({assets, build, operators, start: scenario.start, holdModule: scenario.holdModule, ...options});
      sessions.push(session);
      return {session, client: new Client(session, operators)};
    };
    const desktop = await open({bridge});
    client = desktop.client;
    await withLimit(scenario.run({
      ...desktop, bridge, operators,
      // Vencord Web: no desktop helpers, and the browser reaches the operator over TLS.
      openWeb: async () => open({webPort: await operators[0].listen()})
    }));
  } catch (error) {
    problems.push(stripVTControlCharacters(error.message), ...client?.errors().map(line => "  logged " + line) ?? []);
    await mkdir(results, {recursive: true});
    const {lines, log} = await diagnose({operators, sessions});
    problems.push(...lines);
    await writeFile(join(results, scenario.name + ".log"), stripVTControlCharacters(log));
    await sessions.at(-1)?.page?.screenshot({path: join(results, scenario.name + ".png")}).catch(() => {});
  }
  // These hold for every scenario, including one that has already failed. The browser is gone by then,
  // so nothing can follow the check. The operators stay up to say what they store.
  try {
    await Promise.all(sessions.map(session => session.finish()));
    problems.push(...new Set(sessions.flatMap(({violations}) => [...violations].map(text => "Unexpected network use: " + text))));
    problems.push(...new Set(sessions.flatMap(({errors}) => errors.map(text => "Uncaught plugin error: " + text))));
    const data = (await Promise.all(operators.map(operatorData))).flat();
    problems.push(...findLeaks({operators, data, sessions, assets}));
  } catch (error) {
    problems.push("The traffic check failed: " + error.message);
  }
  for (const stop of stops) await Promise.resolve().then(stop).catch(error => problems.push("Cleanup failed: " + error.message));
  return {name: scenario.name, title: scenario.title, passed: !problems.length, problems, seconds: (Date.now() - started) / 1000};
}

export async function versions(chromium) {
  const {version} = JSON.parse(await readFile(new URL("../node_modules/playwright-core/package.json", import.meta.url), "utf8"));
  return {playwright: version, chromium};
}
