/* global window -- evaluated in the page */
import assert from "node:assert/strict";
import {openDiscord} from "./session.mjs";

// Applies the patches the way Vencord does, but to every module and with nothing hidden.
function inspect() {
  const {wreq} = window.Vencord.Webpack;
  const modules = Object.entries(wreq.m).map(([id, factory]) => {
    const original = Object.getOwnPropertySymbols(factory).find(symbol => symbol.description === "WebpackPatcher.originalFactory");
    return [id, String(original ? factory[original] : factory)];
  });
  const {patches} = window.Vencord.Plugins.plugins.Intercord;
  return {
    modules: modules.length,
    patches: patches.map(({find, replacement}) => {
      const matches = modules.filter(([, source]) => typeof find === "string" ? source.includes(find) : source.search(find) >= 0);
      return {
        find: String(find),
        modules: matches.map(([id, source]) => {
          // Vencord evaluates a factory as an expression, whether it is an arrow function or a method.
          let code = "0," + (source.startsWith("(") ? "" : "function") + source.slice(source.indexOf("("));
          const failures = [];
          for (const {match, replace} of [replacement].flat()) {
            const next = code.replace(match, replace);
            if (next === code) {
              failures.push("no effect: " + String(match).slice(0, 120));
              continue;
            }
            try {
              // Parses the patched module without running it.
              new Function("return " + next);
              code = next;
            } catch (error) {
              failures.push(`${error.message}: ${String(match).slice(0, 120)}`);
            }
          }
          return {id, failures};
        })
      };
    })
  };
}

export async function checkDrift({assets, build}) {
  const session = await openDiscord({assets, build, start: "login"});
  try {
    await session.page.waitForFunction(() => window.Vencord?.Webpack?.wreq && window.loadLazyChunks, undefined, {timeout: 45_000});
    let timeout;
    await Promise.race([
      session.page.evaluate(() => window.loadLazyChunks()),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Discord's modules did not load in 150 seconds")), 150_000); })
    ]).finally(() => clearTimeout(timeout));
    // The loader logs a fatal error and returns. A partial set would hide duplicates.
    assert.ok(session.log.some(line => line.includes("Finished loading all chunks!")), "Discord's modules did not all load");
    const report = await session.page.evaluate(inspect);
    assert.ok(report.modules > 10_000, `Only ${report.modules} modules loaded`);
    assert.ok(report.patches.length > 0, "The plugin has no patches");
    await session.finish();
    return {...report, violations: [...session.violations], problems: driftProblems(report.patches)};
  } finally {
    // Repeating this after finish is harmless, and a failure above must not leave a browser behind.
    await session.browser.close();
  }
}

export function driftProblems(patches) {
  return patches.flatMap(({find, modules}) => {
    const name = JSON.stringify(find);
    if (!modules.length) return [name + " matches no module"];
    const failures = modules.flatMap(({id, failures}) => failures.map(failure => `${name} in module ${id}, ${failure}`));
    // Vencord patches whichever match loads first, so more than one is a matter of luck.
    if (modules.length === 1) return failures;
    const list = applies => modules.filter(({failures}) => !failures.length === applies).map(({id}) => id).join(", ") || "none";
    return [`${name} matches ${modules.length} modules. The patch applies in ${list(true)} and not in ${list(false)}`];
  });
}
