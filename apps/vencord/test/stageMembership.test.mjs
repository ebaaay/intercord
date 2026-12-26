import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { rootCertificates } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

const stage = fileURLToPath(new URL("../../../tools/stage-membership-lab.mjs", import.meta.url));

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "intercord-membership-test-"));
    t.after(() => {
        assert.equal(dirname(root), tmpdir());
        rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(join(root, "src", "plugins"), { recursive: true });
    const gateway = join(root, "gateway.crt"), issuer = join(root, "issuer.crt");
    writeFileSync(gateway, rootCertificates[0] + "\nnot-copied");
    writeFileSync(issuer, rootCertificates[1]);
    const run = (a = "8443", b = "9443", ca = issuer) => spawnSync(process.execPath,
        [stage, root, a, gateway, b, ca], { encoding: "utf8" });
    return { run, gateway, dest: join(root, "src", "userplugins", "intercord") };
}

test("the membership lab requires separate roots, distinct ports and a fresh checkout", t => {
    const { run, gateway, dest } = fixture(t);
    assert.notEqual(run("8443", "8443").status, 0);
    assert.notEqual(run("8443", "9443", gateway).status, 0);
    assert.notEqual(run("443").status, 0);
    assert.notEqual(run("65536").status, 0);
    assert.notEqual(run("127.0.0.1:8443").status, 0);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const path = join(dest, "identityLab.ts");
    const installed = readFileSync(path, "utf8");
    assert.ok(!installed.includes("not-copied"));
    assert.ok(!installed.includes("clipboard") && !installed.includes("openExternal"));
    // The lab's route is copied only here. Its imports are siblings once staged.
    assert.ok(!existsSync(new URL("../plugin/labRoute.ts", import.meta.url)));
    const route = readFileSync(join(dest, "labRoute.ts"), "utf8");
    const imports = [...route.matchAll(/ from "(\.[^"]+)"/g)].map(([, name]) => name);
    assert.ok(imports.length > 0 && imports.every(name => /^\.\/\w+$/.test(name) && existsSync(join(dest, name + ".ts"))));
    assert.equal(readFileSync(join(dest, "lab.ts"), "utf8"), readFileSync(new URL("../plugin/lab.ts", import.meta.url), "utf8"));
    assert.notEqual(run("8444").status, 0);
    assert.equal(readFileSync(path, "utf8"), installed);
});

test("the staged dialog is native-only, cancelable and sends no pairing code through IPC", async t => {
    const { run, dest } = fixture(t);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const requests = [];
    globalThis.testPairDialog = { showMessageBox: async input => {
        requests.push(input);
        return { response: requests.length - 1 };
    } };
    const hook = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "electron") return next("data:text/javascript,export const dialog=globalThis.testPairDialog;");
            if (specifier === "./labRoute") return next("data:text/javascript,export const createLab = pins => pins;");
            return next(specifier, context);
        }
    });
    try {
        const { identityLab } = await import(pathToFileURL(join(dest, "identityLab.ts")).href);
        assert.equal(identityLab.gateway.port, 8443);
        assert.equal(identityLab.issuer.port, 9443);
        assert.equal(identityLab.gateway.network, undefined);
        const { signal } = new AbortController();
        assert.equal(await identityLab.pair("one-use-test-handle", signal), undefined);
        assert.ok(requests[0].detail.includes("one-use-test-handle"));
        assert.equal(requests[0].signal, signal);
        assert.equal(requests[0].defaultId, requests[0].cancelId);
        await assert.rejects(identityLab.pair("cancelled", signal), /cancelled/);
    } finally {
        hook.deregister();
        delete globalThis.testPairDialog;
    }
});
