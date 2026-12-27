/* global document, window -- evaluated in the page */

const tail = (lines, count = 8) => lines.filter(line => line.trim()).slice(-count).map(line => "    " + line.trim().slice(0, 200));

// gateway.exs prints these markers as it goes.
export function gatewayStage(log) {
  const stage = log.includes("harness-ready") ? "It had reported ready." :
    log.includes("harness-starting") ? "It was still starting its services." :
      log.includes("harness-loading") ? "It was still loading its modules." : "Elixir itself has not started, or printed nothing.";
  return [stage, ...tail(log.split("\n").filter(line => !/^harness-/.test(line)))].join("\n");
}

function look() {
  return {
    vencord: !!window.Vencord, plugin: !!window.Vencord?.Plugins?.plugins?.Intercord?.started,
    pins: document.querySelectorAll(".ic-rail-icon").length,
    text: (document.querySelector('[data-ic-slot="page"]') ?? document.body)?.innerText.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  };
}

// Says which part was not ready when a scenario failed, and shows the end of each log.
export async function diagnose({operators, sessions, patience = 5000}) {
  const lines = [], full = [];
  for (const operator of operators) {
    const {text, log} = await operator.state();
    lines.push(`Gateway ${operator.host}: ${text}. Last requests:`, ...tail(operator.received.filter(({via}) => via !== "check")
      .map(({via, method, path, status}) => `${via} ${method} ${path}: ${status}`), 5), "  End of its log:", ...tail(log.split("\n")));
    full.push(`== gateway ${operator.host}`, log);
  }
  for (const [index, {page, loading, log}] of sessions.entries()) {
    let timer;
    const state = await Promise.race([
      page ? page.evaluate(look).catch(error => error.message.split("\n")[0]) : "the page was never created",
      new Promise(resolve => { timer = setTimeout(() => resolve("the page does not respond"), patience); })
    ]);
    clearTimeout(timer);
    const files = `${loading.size} files still loading${loading.size ? ", first " + [...loading][0] : ""}`;
    lines.push(typeof state === "string" ? `Page ${index + 1}: ${files}; ${state}` :
      `Page ${index + 1}: ${files}; ${!state.vencord ? "Vencord has not started" : !state.plugin ? "the plugin has not started" :
        `plugin started, ${state.pins} pins shown`}; it shows "${state.text}"`,
    "  End of its errors and warnings:", ...tail(log.filter(line => /^(?:error|warning|pageerror)/.test(line)).map(line => line.split("\n")[0])));
    full.push(`== page ${index + 1}`, ...log);
  }
  return {lines, log: full.join("\n")};
}
