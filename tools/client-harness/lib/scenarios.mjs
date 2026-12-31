import {readdirSync} from "node:fs";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {stripVTControlCharacters} from "node:util";
import {createBridge} from "./bridge.mjs";
import {Client} from "./client.mjs";
import {results} from "./config.mjs";
import {diagnose} from "./diagnose.mjs";
import {findLeaks, operatorData} from "./leaks.mjs";
import {withLimit} from "./limit.mjs";
import {startOperator} from "./operator.mjs";
import {openDiscord} from "./session.mjs";

// Every file is a scenario of the list or a named helper, so a new one cannot be forgotten.
export function checkList(directory, required, helpers = []) {
  const files = readdirSync(directory).filter(name => name.endsWith(".mjs") && name !== "index.mjs").map(name => name.slice(0, -4));
  const problems = [
    ...[...required, ...helpers].filter(name => !files.includes(name)).map(name => name + " has no file"),
    ...files.filter(name => !required.includes(name) && !helpers.includes(name)).map(name => name + " is not in the folder's index.mjs"),
    ...required.filter((name, index) => required.indexOf(name) !== index).map(name => name + " is listed twice")
  ];
  if (!required.length) problems.push("no scenario is listed");
  if (problems.length) throw new Error("Incomplete scenario list: " + problems.join("; "));
}

export async function loadScenarios(directory, required, helpers) {
  checkList(directory, required, helpers);
  return Promise.all(required.map(async name => {
    const module = await import(new URL(name + ".mjs", directory));
    if (typeof module.run !== "function" || !module.title) throw new Error(name + " must export title and run");
    return {name, hosts: ["intercord.test"], ...module};
  }));
}

// "2/4" is the second of four parts. Together the parts hold every name once.
export function partOf(names, text) {
  const [, part, parts] = (/^([1-9]\d?)\/([1-9]\d?)$/.exec(text) ?? []).map(Number);
  const chosen = part <= parts ? names.filter((_, index) => index % parts === part - 1) : [];
  if (!chosen.length) throw new Error("--part must be like 2/4, and no part may be empty");
  return chosen;
}

// Every name must have a result, and every result must be a pass. There is no skipped state.
export function verdict(required, outcomes) {
  const missing = required.filter(name => !outcomes.some(outcome => outcome.name === name));
  return {missing, passed: !missing.length && outcomes.every(outcome => outcome.passed === true)};
}

// desktop starts the client under test, and makes the bridge to it.
export async function runScenario(scenario, {assets, build, transport, desktop: open = openDiscord, createBridge: bridgeTo = createBridge}) {
  const started = Date.now();
  const sessions = [];
  const stops = [];
  const problems = [];
  let client;
  let operators = [], primaries = [];
  try {
    const starting = scenario.hosts.map(host => (scenario.operator ?? startOperator)(host, {assets, build}));
    const settled = await Promise.allSettled(starting);
    primaries = settled.filter(({status}) => status === "fulfilled").map(({value}) => value);
    stops.push(...primaries.map(operator => () => operator.stop()));
    const failed = settled.find(({status}) => status === "rejected");
    if (failed) throw failed.reason;
    operators = primaries.flatMap(operator => [operator, ...(operator.peers ?? [])]);

    const bridge = bridgeTo(transport, operators, {extend: scenario.extend});
    stops.unshift(() => bridge.stop());
    const start = async (use, options) => {
      const session = await use({
        assets, build, operators, start: scenario.start, holdModule: scenario.holdModule, onSession: started => sessions.push(started), ...options
      });
      return {session, client: new Client(session, operators)};
    };
    // The gateway has its own limit for starting.
    await withLimit((async () => {
      const desktop = await start(open, {bridge});
      let webPort;
      client = desktop.client;
      await scenario.run({
        ...desktop, bridge, operators,
        // Another desktop client of the same operators, with its own browser.
        openSecond: async ({via = "second desktop"} = {}) => {
          const second = bridgeTo(transport, operators, {via, extend: scenario.extend});
          stops.unshift(() => second.stop());
          return {...await start(open, {bridge: second}), bridge: second};
        },
        // Vencord Web: no desktop helpers, and the browser reaches the operator over TLS.
        openWeb: async () => start(openDiscord, {webPort: await (webPort ??= operators[0].listen())})
      });
    })(), scenario.limit);
  } catch (error) {
    // A wait that ran out does not say which one it was. Its lines do, without any of the page's text.
    if (scenario.operator) problems.push([error.message.split("\n")[0], ...new Set(error.stack?.match(/\bmember\/[\w-]+\.mjs:\d+/g))].join(" "));
    else {
      problems.push(stripVTControlCharacters(error.message), ...client?.errors().map(line => "  logged " + line) ?? []);
      await mkdir(results, {recursive: true});
      const {lines, log} = await diagnose({operators, sessions});
      problems.push(...lines);
      await writeFile(join(results, scenario.name + ".log"), stripVTControlCharacters(log));
      await sessions.at(-1)?.page?.screenshot({path: join(results, scenario.name + ".png")}).catch(() => {});
    }
  }
  // These hold for every scenario, including one that has already failed. The browser is gone by then,
  // so nothing can follow the check. The operators stay up to say what they store.
  try {
    await Promise.all(sessions.map(session => session.finish()));
    if (scenario.operator) {
      if (sessions.some(({errors}) => errors.length)) problems.push("Uncaught member plugin error");
      const checks = (await Promise.all(primaries.map(operator => operator.audit(sessions)))).flat();
      if (checks.length) problems.push("Member traffic audit failed");
      const violations = [...new Set(sessions.flatMap(session => [...session.violations]))];
      if (violations.length) {
        problems.push("Unexpected member network use");
        if (!checks.length) {
          // The audit already searched the tried HTTP paths. Keep query values and diagnostic bodies out of the log.
          problems.push(...violations.map(text => text.split("?", 1)[0].replace(/\d{7,}/g, "[id]")));
        }
      }
    } else {
      problems.push(...new Set(sessions.flatMap(({violations}) => [...violations].map(text => "Unexpected network use: " + text))));
      problems.push(...new Set(sessions.flatMap(({errors}) => errors.map(text => "Uncaught plugin error: " + text))));
      const data = (await Promise.all(operators.map(operatorData))).flat();
      problems.push(...findLeaks({operators, data, sessions, assets}));
    }
  } catch (error) {
    problems.push("The traffic check failed: " + error.message);
  }
  for (const stop of stops) await Promise.resolve().then(stop).catch(error => problems.push("Cleanup failed: " + error.message));
  return {name: scenario.name, title: scenario.title, passed: !problems.length, problems, seconds: (Date.now() - started) / 1000};
}

export async function versions(chromium) {
  const {version} = JSON.parse(await readFile(new URL("../node_modules/playwright-core/package.json", import.meta.url), "utf8"));
  return {playwright: version, ...chromium && {chromium}};
}
