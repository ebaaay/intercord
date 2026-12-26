import assert from "node:assert/strict";
import {test} from "node:test";
import {display} from "./display.mjs";
import {problems, unproven} from "./verdict.mjs";

const pass = name => ({name, pass: true});
const done = {done: true, electron: "44.13.2"};
const check = (...lines) => problems(["a", "b"], "44.13.2", lines);

test("accepts exactly the expected checks", () => assert.deepEqual(check(pass("a"), pass("b"), done), []));
test("a missing check fails the run", () => assert.deepEqual(check(pass("a"), done), ["missing: b"]));
test("a renamed check fails twice", () =>
  assert.deepEqual(check(pass("a"), pass("B"), done), ["missing: b", "unexpected: B"]));
test("a repeated check fails", () => assert.deepEqual(check(pass("a"), pass("b"), pass("b"), done), ["reported 2 times: b"]));
test("a failed check fails", () =>
  assert.deepEqual(check(pass("a"), {name: "b", pass: false, message: "no"}, done), ["failed: b: no"]));
test("a crash or an early end fails", () => {
  assert.deepEqual(check(pass("a"), pass("b")), ["did not finish"]);
  assert.deepEqual(check(pass("a"), pass("b"), done, {error: "exit 1"}), ["crashed: exit 1"]);
});
test("another Electron version fails", () =>
  assert.deepEqual(check(pass("a"), pass("b"), {done: true, electron: "44.0.0"}), ["ran Electron 44.0.0, expected 44.13.2"]));

test("every check needs a fault in every profile", () => {
  const profiles = {one: {checks: ["a"]}, two: {checks: ["a", "b"]}};
  assert.deepEqual(unproven(profiles, [{check: "a", profiles: ["one", "two"]}, {check: "b", profiles: ["two"]}]), []);
  assert.deepEqual(unproven(profiles, [{check: "a", profiles: ["one"]}]), ["two: a", "two: b"]);
  assert.ok(unproven(profiles, [{check: "b", profiles: ["one"]}]).includes("unknown one: b"));
});
test("a real desktop needs an explicit choice", async () => {
  await assert.rejects(display("darwin", false), /--visible/);
  assert.deepEqual(await display("darwin", true), {});
  assert.deepEqual(await display("win32", false), {});
});
