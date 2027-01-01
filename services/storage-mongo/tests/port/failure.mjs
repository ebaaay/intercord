// What a helper script of the port tests says when it fails. Only the place and,
// for a comparison of two numbers such as HTTP statuses, those. Never print
// exceptions, assertions, HTTP bodies, process output or private credentials.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export function fail(script, error) {
    const name = basename(fileURLToPath(script));
    const places = (error?.stack ?? "").split("\n").filter(line => line.includes(`/${name}:`));
    const lines = places.map(line => line.match(/:(\d+):\d+\)?$/)?.[1]).filter(Boolean);
    const { actual, expected } = error ?? {};
    const numbers = Number.isInteger(actual) && Number.isInteger(expected) ? `: ${actual}, not ${expected}` : "";
    process.stdout.write(`failed at ${name}:${lines.join(" < ") || "?"}${numbers}\n`, () => process.exit(1));
}
