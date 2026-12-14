import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rootCertificates } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../../../tools/stage-lab.mjs", import.meta.url));
const ip = "192.0.2.42";

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "intercord-stage-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const checkout = join(dir, "Vencord");
    const cert = join(dir, "root.crt");
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(cert, rootCertificates[0]);
    const stage = (...args) => spawnSync(process.execPath, [script, checkout, ip, cert, ...args], { encoding: "utf8" });
    return { dir, stage, plugins: join(checkout, "src/plugins"), dest: join(checkout, "src/userplugins/intercord") };
}

test("staging rejects a file in place of src/plugins before overwriting any source", t => {
    const { stage, plugins, dest } = fixture(t);
    writeFileSync(plugins, "not a directory");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "lab.ts"), "// existing configuration");

    const result = stage();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: node tools\/stage-lab\.mjs/);
    assert.deepEqual(readdirSync(dest), ["lab.ts"]);
    assert.equal(readFileSync(join(dest, "lab.ts"), "utf8"), "// existing configuration");
});

test("staging reads the guest file at runtime and restaging without it restores read-only access", async t => {
    const { dir, stage, plugins, dest } = fixture(t);
    mkdirSync(plugins);
    const guest = join(dir, "guest token");
    const config = join(dest, "lab.ts");
    writeFileSync(guest, "a".repeat(32));

    const first = stage(guest);
    assert.equal(first.status, 0, first.stderr);
    for (const name of ["index.tsx", "LICENSE"]) {
        assert.deepEqual(readFileSync(join(dest, name)), readFileSync(new URL("../plugin/" + name, import.meta.url)));
    }
    assert.ok(!readFileSync(config, "utf8").includes("a".repeat(32)));
    writeFileSync(guest, "b".repeat(32));
    assert.equal((await import(pathToFileURL(config))).lab.token, "b".repeat(32));

    const second = stage();
    assert.equal(second.status, 0, second.stderr);
    const { lab } = await import(pathToFileURL(config).href + "?readonly");
    assert.equal(lab.ip, ip);
    assert.equal(lab.token, undefined);
    assert.equal(readFileSync(guest, "utf8"), "b".repeat(32));
});
