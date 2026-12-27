// node tools/check-serein.mjs <clean Serein checkout> <UTF-8 history.json or guild.json>... [--fetch]
// Requires Git, a Rust linker and Cargo from the Rust version in Serein's rust-toolchain.toml. Allow Cargo to download dependencies
// with --fetch on the first run. Subsequent checks run offline by default.
import {execFileSync, spawnSync} from "node:child_process";
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const revision = "d1ab63966a129f93577bf82f5279a573975331c7";
const fetch = process.argv.at(-1) === "--fetch";
const [checkout, ...inputs] = process.argv.slice(2, fetch ? -1 : undefined);
if (!inputs.length || inputs.some(input => input.startsWith("--"))) {
  throw new Error("Usage: node tools/check-serein.mjs <Serein checkout> <history.json or guild.json>... [--fetch]");
}
const git = (...args) => execFileSync("git", args, {cwd: checkout, encoding: "utf8"}).trim();
if (git("rev-parse", "HEAD") !== revision || git("status", "--porcelain")) {
  throw new Error(`Expected a clean Serein checkout at ${revision}`);
}

const cwd = mkdtempSync(join(tmpdir(), "intercord-serein-"));
try {
  const protocol = resolve(checkout, "crates/discord-protocol");
  const source = fileURLToPath(new URL("./check-serein.rs", import.meta.url));
  copyFileSync(join(checkout, "Cargo.lock"), join(cwd, "Cargo.lock"));
  writeFileSync(join(cwd, "Cargo.toml"), `
[workspace]
[package]
name = "check-serein"
version = "0.1.0"
edition = "2024"
[[bin]]
name = "check-serein"
path = ${JSON.stringify(source)}
[dependencies]
discord-protocol = { path = ${JSON.stringify(protocol)} }
model = { path = ${JSON.stringify(resolve(checkout, "crates/model"))} }
serde_json = "1"
`);
  const args = ["run", "--quiet"];
  if (!fetch) args.push("--offline");
  const result = spawnSync("cargo", [...args, "--", ...inputs.map(input => resolve(input))], {cwd, stdio: "inherit"});
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(cwd, {recursive: true, force: true});
}
