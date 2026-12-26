// Runs outside the sandbox and trusts nothing but the result lines, so a run that dies early cannot pass.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { IMPLEMENTED, NOT_IMPLEMENTED, PARTS } from "./checks.mjs";

export const EXIT = { ok: 0, failed: 1, notImplemented: 3 };

function validParts(parts) {
    return parts !== null && typeof parts === "object" && !Array.isArray(parts) &&
        Object.keys(parts).sort().join() === [...PARTS].sort().join() &&
        Object.values(parts).every(part => typeof part?.path === "string" && part.path !== "" && typeof part.stub === "boolean");
}

export function judge(lines, { allowNotImplemented = false, implemented = IMPLEMENTED, notImplemented = NOT_IMPLEMENTED } = {}) {
    const problems = [];
    const results = new Map();
    const parts = [];
    const faults = [];
    let ended = false;
    for (const line of lines) {
        if (ended) problems.push("a result was written after the end of the run");
        if (line?.end === true) ended = true;
        else if (line && Object.hasOwn(line, "parts")) parts.push(line.parts);
        else if (line && Object.hasOwn(line, "faults")) faults.push(line.faults);
        else if (results.has(line?.name)) problems.push(`${line.name}: reported twice`);
        else results.set(line?.name, line);
    }
    if (!ended) problems.push("the run stopped before its end");
    if (parts.length !== 1) problems.push(`the run named its parts ${parts.length} times instead of once`);
    else if (!validParts(parts[0])) problems.push(`the run must name exactly these parts: ${PARTS.join(", ")}`);
    if (faults.length !== 1 || !Array.isArray(faults[0])) problems.push("the run must say exactly once which checks have a fault that they catch");
    else for (const name of implemented) if (!faults[0].includes(name)) problems.push(`${name}: has no entry in proofs, so nothing shows that it can fail`);
    for (const name of implemented) {
        const result = results.get(name);
        if (!result) problems.push(`${name}: missing`);
        else if (result.status !== "pass") problems.push(`${name}: ${result.status}`);
    }
    for (const name of notImplemented) {
        const result = results.get(name);
        if (!result) problems.push(`${name}: missing`);
        else if (result.status !== "not implemented") problems.push(`${name}: claims "${result.status}" but is listed as not implemented`);
    }
    for (const name of results.keys()) {
        if (!implemented.includes(name) && !notImplemented.includes(name)) problems.push(`${name}: unknown check`);
    }
    const known = parts.length === 1 && validParts(parts[0]) ? parts[0] : null;
    const stubs = known ? PARTS.filter(kind => known[kind].stub) : PARTS;
    const accepted = problems.length === 0 && notImplemented.length === 0 && stubs.length === 0;
    const code = problems.length ? EXIT.failed : accepted || allowNotImplemented ? EXIT.ok : EXIT.notImplemented;
    return { code, problems, parts: known, stubs, accepted, passed: implemented.length, open: notImplemented.length };
}

export function describe({ problems, parts, stubs, accepted, passed, open }) {
    // "Not a stub" is only what a part says about itself, so name the file for a person to check.
    const lines = parts ? PARTS.map(kind => `${kind.padEnd(10)} ${parts[kind].stub ? "stub           " : "says it is real"} ${parts[kind].path}`) : [];
    if (problems.length) return [...lines, ...problems.map(problem => `FAILED  ${problem}`)];
    return [
        ...lines,
        `All ${passed} implemented checks passed.`,
        accepted ? "Every check is implemented and every part says that it is real."
            : `Milestone 15 is NOT accepted: ${open} checks not implemented, stub parts: ${stubs.join(", ") || "none"}.`
    ];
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
    const verdict = judge(lines, { allowNotImplemented: flags.includes("--allow-not-implemented") });
    for (const line of describe(verdict)) console.log(line);
    process.exitCode = verdict.code;
}
