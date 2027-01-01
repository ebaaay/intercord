// Runs outside the sandbox and trusts nothing but the result lines, so a run that dies early cannot pass.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ACCEPTANCE, IMPLEMENTED, NOT_IMPLEMENTED, PARTS, realPart } from "./checks.mjs";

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
    const stubs = known ? PARTS.filter(kind => known[kind].stub || known[kind].path !== realPart(kind)) : PARTS;
    const accepted = problems.length === 0 && notImplemented.length === 0 && stubs.length === 0;
    const code = problems.length ? EXIT.failed : accepted || allowNotImplemented ? EXIT.ok : EXIT.notImplemented;
    return { code, problems, parts: known, stubs, accepted, passed: implemented.length, open: notImplemented.length };
}

// Every group once, each with real parts only, and nothing left over. `runs` holds the lines of each run.
export function judgeAcceptance(runs, { groups = ACCEPTANCE, notImplemented = NOT_IMPLEMENTED } = {}) {
    const problems = [];
    // A list that lost its checks would otherwise accept a run that tested nothing.
    if (!Object.keys(groups).length) problems.push("there is no group to judge");
    for (const [group, names] of Object.entries(groups)) if (!names.length) problems.push(`${group}: has no check`);
    const all = [...Object.values(groups).flat(), ...notImplemented];
    for (const name of new Set(all.filter((name, index) => all.indexOf(name) !== index))) problems.push(`${name}: is listed twice`);
    const named = runs.map(lines => lines.filter(line => line && Object.hasOwn(line, "group")).map(line => line.group).join());
    for (const group of Object.keys(groups)) {
        const count = named.filter(name => name === group).length;
        if (count !== 1) problems.push(`${group}: ran ${count} times instead of once`);
    }
    for (const [index, lines] of runs.entries()) {
        const group = named[index];
        if (!Object.hasOwn(groups, group)) {
            problems.push(`a run of an unknown group "${group}"`);
            continue;
        }
        const verdict = judge(lines.filter(line => !(line && Object.hasOwn(line, "group"))), { implemented: groups[group], notImplemented: [] });
        problems.push(...verdict.problems.map(problem => `${group}: ${problem}`));
        if (verdict.stubs.length) problems.push(`${group}: these parts are not the real ones: ${verdict.stubs.join(", ")}`);
    }
    const accepted = problems.length === 0 && notImplemented.length === 0;
    return { code: problems.length ? EXIT.failed : accepted ? EXIT.ok : EXIT.notImplemented, problems, accepted, notImplemented };
}

export function describeAcceptance({ problems, accepted, notImplemented }) {
    if (problems.length) return problems.map(problem => `FAILED  ${problem}`);
    return [
        ...notImplemented.map(name => `not implemented  ${name}`),
        accepted ? "Every check of every group passed with real parts. Milestone 15 passes its acceptance check."
            : `Every group passed, but milestone 15 is NOT accepted: ${notImplemented.length} checks not implemented.`
    ];
}

export function describe({ problems, parts, stubs, accepted, passed, open }) {
    const lines = parts ? PARTS.map(kind => `${kind.padEnd(10)} ${stubs.includes(kind) ? "stub" : "real"} ${parts[kind].path}`) : [];
    if (problems.length) return [...lines, ...problems.map(problem => `FAILED  ${problem}`)];
    return [
        ...lines,
        `All ${passed} implemented checks passed.`,
        accepted ? "Every check is implemented and every part is real."
            : `Milestone 15 is NOT accepted: ${open} checks not implemented, stub parts: ${stubs.join(", ") || "none"}.`
    ];
}

export function parse(text) {
    return text.split("\n").filter(Boolean).map(line => {
        try { return JSON.parse(line); } catch { return { name: "unreadable result line", status: "fail" }; }
    });
}

// By its real path. Started through a link, it would otherwise judge nothing and exit with 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    const words = process.argv.slice(2);
    const flags = words.filter(word => word.startsWith("--"));
    const read = file => {
        try { return parse(readFileSync(file, "utf8")); } catch { return []; /* No file means no results. */ }
    };
    const files = words.filter(word => !word.startsWith("--"));
    const allowNotImplemented = flags.includes("--allow-not-implemented");
    let verdict;
    if (flags.includes("--acceptance")) {
        verdict = judgeAcceptance(files.map(read));
        for (const line of describeAcceptance(verdict)) console.log(line);
        if (allowNotImplemented && verdict.code === EXIT.notImplemented) verdict.code = EXIT.ok;
    } else if (flags.some(flag => flag.startsWith("--group="))) {
        // One group alone, which accepts nothing but must be whole.
        const group = flags.find(flag => flag.startsWith("--group=")).slice(8);
        verdict = judgeAcceptance([read(files[0])], { groups: { [group]: Object.hasOwn(ACCEPTANCE, group) ? ACCEPTANCE[group] : [] }, notImplemented: [] });
        for (const problem of verdict.problems) console.log(`FAILED  ${problem}`);
        if (!verdict.problems.length) console.log(`All ${ACCEPTANCE[group].length} checks of the group ${group} passed with real parts.`);
    } else {
        verdict = judge(read(files[0]), { allowNotImplemented });
        for (const line of describe(verdict)) console.log(line);
    }
    process.exitCode = verdict.code;
}
