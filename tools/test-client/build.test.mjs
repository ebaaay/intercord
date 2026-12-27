// Downloads Vencord for each build and needs a committed plugin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { signInOrigin } from "../../apps/vencord/plugin/signInOrigin.ts";
import { checkoutCommit, gitEnv, installLocked } from "../plugin-types/vencord.mjs";
import { checkedSums, files, isNetworkPath, newFolder, uncommitted } from "./checks.mjs";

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

function git(cwd, ...args) {
  const { status, stdout, stderr } = spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
  assert.equal(status, 0, stderr);
  return stdout.trimEnd();
}

// A repository with one plugin file and one commit.
function sample(folder) {
  mkdirSync(join(folder, "plugin"), { recursive: true });
  git(folder, "init", "--quiet");
  writeFileSync(join(folder, "plugin/index.ts"), "one\n");
  git(folder, "add", "plugin/index.ts");
  git(folder, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "one");
  return folder;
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
  const head = git(repository, "rev-parse", "HEAD");
  assert.deepEqual([about.signInOrigin, about.commit], [origin, head]);
  assert.deepEqual(readdirSync(out).sort(), ["build.json", "package.json", ...Object.keys(sha256)].sort());
  let named = 0;
  for (const [name, digest] of Object.entries(sha256)) {
    const text = readFileSync(join(out, name), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), digest);
    assert.ok(!/id\.intercord\.test|isolated-compose/.test(text), name);
    if (name.endsWith(".js")) assert.match(text, /^\/\/ Updater Disabled: true$/m);
    named += text.split(origin).length - 1;
  }
  assert.equal(named, 1);
  // The same input gives the same files, so both copies of Vesktop can be compared.
  const again = join(out, "..", "again");
  assert.equal(run(origin, again).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(again, "build.json"), "utf8")).sha256, sha256);
});

test("a build that is not what it should be is not written", () => {
  const text = "// Vencord\n// Updater Disabled: true\n";
  const plain = new Map(files.map(name => [name, text]));
  const pinned = new Map(plain).set(files[0], text + JSON.stringify(origin));
  assert.deepEqual(Object.keys(checkedSums(origin, { ordinary: plain, test: pinned })), files);
  const changed = (map, name, value) => new Map(map).set(name, value);
  for (const [builds, expected] of [
    [{ ordinary: pinned, test: pinned }, /ordinary build names/],
    [{ ordinary: plain, test: plain }, /exactly once/],
    [{ ordinary: plain, test: changed(pinned, files[0], pinned.get(files[0]).repeat(2)) }, /exactly once/],
    ...files.slice(1).map(name => [{ ordinary: plain, test: changed(pinned, name, text + "more") }, /differs from an ordinary build/]),
    [{ ordinary: changed(plain, files[1], "x"), test: changed(pinned, files[1], "x") }, /updater/],
    [{ ordinary: plain, test: changed(pinned, files[0], JSON.stringify(origin)) }, /updater/]
  ]) assert.throws(() => checkedSums(origin, builds), expected);
});

test("only a new folder outside the repository is accepted, whatever it is called", t => {
  const { folder, out } = setup(t);
  assert.ok(newFolder(out, repository).endsWith("client"));
  assert.throws(() => newFolder("client", repository), /absolute path/);
  mkdirSync(join(folder, "used"));
  assert.throws(() => newFolder(join(folder, "used"), repository), /Nothing is overwritten/);
  // A link, a name that only looks like the parent folder, and a share of this computer.
  symlinkSync(repository, join(folder, "link"), "junction");
  for (const path of [join(folder, "link", "client"), join(repository, "..client"), join(repository, "apps/vencord/client")]) {
    assert.throws(() => newFolder(path, repository), /outside the repository/, path);
  }
});

test("a network path is refused, a local one in long form is not", t => {
  for (const share of [String.raw`\\server\share\client`, String.raw`\\localhost\D$\client`, String.raw`\\?\UNC\server\share\client`, String.raw`\\.\unc\server\share`]) {
    assert.equal(isNetworkPath(share), true, share);
    if (process.platform === "win32") assert.throws(() => newFolder(share, repository), { message: "Choose a folder on a local drive" }, share);
  }
  for (const local of [String.raw`D:\client`, String.raw`\\?\D:\client`, String.raw`\\.\D:\client`, "/home/client", String.raw`D:\a\\server\b`]) {
    assert.equal(isNetworkPath(local), false, local);
  }
  if (process.platform === "win32") {
    const { out } = setup(t);
    assert.ok(newFolder("\\\\?\\" + out, repository).endsWith("client"));
  }
});

test("a package that does not match the lockfile's hash is not installed", t => {
  const { folder } = setup(t);
  const lock = JSON.parse(readFileSync(join(repository, "package-lock.json"), "utf8"));
  const good = join(folder, "good"), bad = join(folder, "bad"), lockfile = join(folder, "lock.json");
  mkdirSync(good);
  mkdirSync(bad);
  const installed = installLocked("ws", join(repository, "package-lock.json"), good);
  assert.equal(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version, lock.packages["node_modules/ws"].version);
  lock.packages["node_modules/ws"].integrity = "sha512-" + Buffer.alloc(64).toString("base64");
  writeFileSync(lockfile, JSON.stringify(lock));
  assert.throws(() => installLocked("ws", lockfile, bad), /npm-cli.js ci .* exited with/);
});

test("a wrong address or wrong arguments are refused before anything is built", t => {
  const { run, folder, out } = setup(t);
  for (const address of ["http://sign-in.unregisteredzone", origin + "/", origin + "/pair", origin + ":443", "https://127.0.0.1", "sign-in.unregisteredzone"]) {
    const { status, stderr } = run(address, out);
    assert.ok(status !== 0 && /canonical HTTPS origin|Invalid domain|Expected a DNS domain/.test(stderr), address + stderr);
  }
  assert.match(run(origin, join(repository, "client")).stderr, /outside the repository/);
  for (const args of [[], [origin], [origin, out, "more"]]) assert.match(run(...args).stderr, /Usage/);
  assert.deepEqual(readdirSync(folder), []);
});

test("a download started from a git hook leaves the hook's repository alone", t => {
  const { folder } = setup(t);
  const hooked = sample(join(folder, "hooked")), source = sample(join(folder, "source")), checkout = join(folder, "checkout");
  writeFileSync(join(source, "plugin/index.ts"), "two\n");
  git(source, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-am", "two");
  const state = () => [git(hooked, "rev-parse", "HEAD"), git(hooked, "symbolic-ref", "HEAD"), git(hooked, "status", "--porcelain")];
  const before = state(), commit = git(source, "rev-parse", "HEAD");
  mkdirSync(checkout);
  const hook = { GIT_DIR: join(hooked, ".git"), GIT_WORK_TREE: hooked, GIT_INDEX_FILE: join(hooked, ".git/index") };
  t.after(() => Object.keys(hook).forEach(name => delete process.env[name]));
  Object.assign(process.env, hook);
  checkoutCommit(source, commit, checkout);
  assert.deepEqual(state(), before);
  assert.equal(git(checkout, "rev-parse", "HEAD"), commit);
});

test("plugin files that git hides are found", t => {
  const { folder } = setup(t);
  const cases = {
    clean: [() => {}, []],
    exclude: [root => {
      writeFileSync(join(root, ".git/info/exclude"), "extra.ts\n");
      writeFileSync(join(root, "plugin/extra.ts"), "x");
    }, ["hidden by an ignore rule: plugin/extra.ts"]],
    global: [root => {
      writeFileSync(join(root, ".git/ignore"), "extra.ts\n");
      git(root, "config", "core.excludesFile", join(root, ".git/ignore"));
      writeFileSync(join(root, "plugin/extra.ts"), "x");
    }, ["hidden by an ignore rule: plugin/extra.ts"]],
    untracked: [root => {
      git(root, "config", "status.showUntrackedFiles", "no");
      writeFileSync(join(root, "plugin/extra.ts"), "x");
    }, ["?? plugin/extra.ts"]],
    ...Object.fromEntries(["--assume-unchanged", "--skip-worktree"].map(flag => [flag, [root => {
      git(root, "update-index", flag, "plugin/index.ts");
      writeFileSync(join(root, "plugin/index.ts"), "changed");
    }, ["not compared by git: plugin/index.ts"]]]))
  };
  for (const [name, [change, expected]] of Object.entries(cases)) {
    const root = sample(join(folder, "case" + name));
    change(root);
    assert.deepEqual(uncommitted((...args) => git(root, ...args), ["plugin"], "plugin"), expected, name);
  }
});
