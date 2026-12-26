// Needs one earlier `npm run typecheck:plugin`, like the tests beside it, and a committed plugin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { signInOrigin } from "../../apps/vencord/plugin/signInOrigin.ts";

const script = fileURLToPath(new URL("build.mjs", import.meta.url));
const repository = fileURLToPath(new URL("../..", import.meta.url));
const constant = new URL("../../apps/vencord/plugin/signInOrigin.ts", import.meta.url);
const origin = "https://sign-in.unregisteredzone";

function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), "intercord-client-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { folder, run, out: join(folder, "client") };
}

// Whoever chooses the project's address changes this test in the same commit.
test("the repository names no sign-in service", () => {
  assert.equal(signInOrigin, undefined);
});

test("a test build has the address once and the repository stays as it was", t => {
  const { run, out } = setup(t);
  const before = readFileSync(constant, "utf8");
  // The script also makes an ordinary build and fails if that has the address.
  const { status, stderr } = run(origin, out);
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(constant, "utf8"), before);
  const { sha256, ...about } = JSON.parse(readFileSync(join(out, "build.json"), "utf8"));
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).stdout.trim();
  assert.deepEqual([about.signInOrigin, about.commit], [origin, head]);
  assert.deepEqual(readdirSync(out).sort(), ["build.json", "package.json", ...Object.keys(sha256)].sort());
  let named = 0;
  for (const [name, digest] of Object.entries(sha256)) {
    const text = readFileSync(join(out, name), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), digest);
    assert.ok(!/id\.intercord\.test|isolated-compose/.test(text), name);
    named += text.split(origin).length - 1;
  }
  assert.equal(named, 1);
  // The same input gives the same files, so both copies of Vesktop can be compared.
  const again = join(out, "..", "again");
  assert.equal(run(origin, again).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(again, "build.json"), "utf8")).sha256, sha256);
});

test("a wrong address, a used folder or one in the repository is refused before anything is built", t => {
  const { run, folder, out } = setup(t);
  for (const address of ["http://sign-in.unregisteredzone", origin + "/", origin + "/pair", origin + ":443", "https://127.0.0.1", "sign-in.unregisteredzone"]) {
    const { status, stderr } = run(address, out);
    assert.ok(status !== 0 && /canonical HTTPS origin|Invalid domain|Expected a DNS domain/.test(stderr), address + stderr);
  }
  mkdirSync(join(folder, "used"));
  assert.match(run(origin, join(folder, "used")).stderr, /Nothing is overwritten/);
  assert.match(run(origin, join(repository, "apps/vencord/client")).stderr, /outside the repository/);
  for (const args of [[], [origin], [origin, out, "more"]]) assert.match(run(...args).stderr, /Usage/);
  assert.deepEqual(readdirSync(folder), ["used"]);
});
