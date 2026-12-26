import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IMPLEMENTED, NOT_IMPLEMENTED } from "../lib/checks.mjs";
import { EXIT, judge, parse } from "../lib/verdict.mjs";

const stubs = { sfu: { name: "stub", stub: true }, signaling: { name: "stub", stub: true }, page: { name: "stub", stub: true } };
const good = () => [
    { parts: stubs },
    ...IMPLEMENTED.map(name => ({ name, status: "pass" })),
    ...NOT_IMPLEMENTED.map(name => ({ name, status: "not implemented" })),
    { end: true }
];
const partial = lines => judge(lines, { allowNotImplemented: true });

test("a complete partial run passes only when unfinished checks are allowed", () => {
    assert.equal(partial(good()).code, EXIT.ok);
    assert.equal(judge(good()).code, EXIT.notImplemented);
});

test("every implemented check is required by name", () => {
    for (const name of IMPLEMENTED) {
        const missing = partial(good().filter(line => line.name !== name));
        assert.equal(missing.code, EXIT.failed);
        assert.deepEqual(missing.problems, [`${name}: missing`]);
        for (const status of ["fail", "skipped", "not implemented", undefined]) {
            const result = partial(good().map(line => line.name === name ? { name, status } : line));
            assert.deepEqual(result.problems, [`${name}: ${status}`]);
        }
    }
});

test("an unfinished check can neither disappear nor claim a pass", () => {
    for (const name of NOT_IMPLEMENTED) {
        assert.deepEqual(partial(good().filter(line => line.name !== name)).problems, [`${name}: missing`]);
        assert.equal(partial(good().map(line => line.name === name ? { name, status: "pass" } : line)).code, EXIT.failed);
    }
});

test("a run that stops early, repeats itself or reports unknown names fails", () => {
    const name = IMPLEMENTED[0];
    assert.equal(partial([]).code, EXIT.failed);
    assert.equal(partial(good().slice(0, -1)).code, EXIT.failed);
    assert.equal(partial(good().slice(1)).code, EXIT.failed);
    assert.equal(partial([{ name, status: "fail" }, ...good()]).code, EXIT.failed);
    assert.equal(partial([{ name: "renamed", status: "pass" }, ...good()]).code, EXIT.failed);
    assert.equal(partial([...good(), { name: "late", status: "pass" }]).code, EXIT.failed);
    assert.equal(partial(parse("{\"parts\":{}}\nnot json\n{\"end\":true}")).code, EXIT.failed);
});

test("the names are the agreed ones", () => {
    assert.equal(new Set([...IMPLEMENTED, ...NOT_IMPLEMENTED]).size, 19);
});

test("the program exits with the verdict", () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-it-"));
    const program = fileURLToPath(new URL("../lib/verdict.mjs", import.meta.url));
    try {
        const file = join(directory, "results");
        const run = (lines, ...flags) => {
            writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n"));
            return spawnSync(process.execPath, [program, file, ...flags], { encoding: "utf8" });
        };
        const ok = run(good(), "--allow-not-implemented");
        assert.equal(ok.status, 0);
        assert.match(ok.stdout, /NOT accepted: 9 checks not implemented, stub parts: sfu, signaling, page/);
        assert.equal(run(good()).status, 3);
        const skipped = run(good().slice(0, -2), "--allow-not-implemented");
        assert.equal(skipped.status, 1);
        assert.match(skipped.stdout, /missing/);
        rmSync(file);
        assert.equal(spawnSync(process.execPath, [program, file]).status, 1);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
