// Runs outside the sandbox and trusts nothing but the result lines, so a run that dies early cannot pass.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { IMPLEMENTED, NOT_IMPLEMENTED } from "./checks.mjs";

export const EXIT = { ok: 0, failed: 1, notImplemented: 3 };

export function judge(lines, { allowNotImplemented = false } = {}) {
    const problems = [];
    const results = new Map();
    let parts = null;
    let ended = false;
    for (const line of lines) {
        if (ended) problems.push("a result was written after the end of the run");
        if (line.end === true) ended = true;
        else if (line.parts) parts = line.parts;
        else if (results.has(line.name)) problems.push(`${line.name}: reported twice`);
        else results.set(line.name, line);
    }
    if (!ended) problems.push("the run stopped before its end");
    if (!parts) problems.push("the run did not say which parts it used");
    for (const name of IMPLEMENTED) {
        const result = results.get(name);
        if (!result) problems.push(`${name}: missing`);
        else if (result.status !== "pass") problems.push(`${name}: ${result.status}`);
    }
    for (const name of NOT_IMPLEMENTED) {
        const result = results.get(name);
        if (!result) problems.push(`${name}: missing`);
        else if (result.status !== "not implemented") problems.push(`${name}: claims "${result.status}" but is listed as not implemented`);
    }
    for (const name of results.keys()) {
        if (!IMPLEMENTED.includes(name) && !NOT_IMPLEMENTED.includes(name)) problems.push(`${name}: unknown check`);
    }
    const stubs = Object.entries(parts ?? {}).filter(([, part]) => part.stub !== false).map(([kind]) => kind);
    const partial = NOT_IMPLEMENTED.length > 0 || stubs.length > 0;
    const code = problems.length ? EXIT.failed : partial && !allowNotImplemented ? EXIT.notImplemented : EXIT.ok;
    return { code, problems, stubs, partial };
}

export function parse(text) {
    return text.split("\n").filter(Boolean).map(line => {
        try { return JSON.parse(line); } catch { return { name: "unreadable result line", status: "fail" }; }
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [file, ...flags] = process.argv.slice(2);
    let lines = [];
    try { lines = parse(readFileSync(file, "utf8")); } catch { /* No file means no results. */ }
    const { code, problems, stubs } = judge(lines, { allowNotImplemented: flags.includes("--allow-not-implemented") });
    for (const problem of problems) console.log(`FAILED  ${problem}`);
    if (problems.length === 0) {
        console.log(`All ${IMPLEMENTED.length} implemented checks passed.`);
        console.log(`Milestone 15 is NOT accepted: ${NOT_IMPLEMENTED.length} checks not implemented, stub parts: ${stubs.join(", ") || "none"}.`);
    }
    process.exitCode = code;
}
