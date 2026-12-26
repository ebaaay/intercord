import {appendFileSync} from "node:fs";

export const config = JSON.parse(process.env.ELECTRON_IT ?? "{}");

export function report(line) {
  if (config.results) appendFileSync(config.results, JSON.stringify(line) + "\n");
  else console.error(line);
}
