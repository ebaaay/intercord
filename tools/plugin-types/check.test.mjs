// Proves that the check still fails on the mistakes it exists for. Needs one earlier `npm run typecheck:plugin`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("check.mjs", import.meta.url));
const plugin = fileURLToPath(new URL("../../apps/vencord/plugin", import.meta.url));

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), "intercord-types-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("fails when there is nothing to check", t => {
  const { status, stderr } = spawnSync(process.execPath, [check, folder(t)], { encoding: "utf8" });
  assert.match(stderr, /No TypeScript files in/);
  assert.notEqual(status, 0);
});

// One compiler run covers every mistake, because each run takes a while.
test("reports mistakes in every file, imported or not", t => {
  const copy = folder(t);
  cpSync(plugin, copy, { recursive: true });
  writeFileSync(join(copy, "mistakes.tsx"), [
    'import { Button } from "@components/Button";',
    'import { canPost, notExported } from "./chat";',
    'import { ForumConversation } from "./ForumConversation";',
    'export const vencordProp = <Button size="enormous">Send</Button>;',
    "export const pluginProp = (props: Parameters<typeof ForumConversation>[0]) => <ForumConversation {...props} expanded=\"yes\" />;",
    'export const argument = canPost("general");',
    "export { notExported };"
  ].join("\n"));
  // Nothing imports these two, and draft.ts would hide draft.tsx from a glob.
  mkdirSync(join(copy, "nested"));
  writeFileSync(join(copy, "nested/unused.ts"), 'export const nested: number = "text";\n');
  writeFileSync(join(copy, "draft.tsx"), 'export const twin: number = "text";\n');
  const { status, stdout } = spawnSync(process.execPath, [check, copy], { encoding: "utf8" });
  const errors = [...stdout.matchAll(/^(\S+)\((\d+),\d+\): error (TS\d+)/gm)].map(([, file, line, code]) => [file, Number(line), code]);
  const file = "apps/vencord/plugin/mistakes.tsx";
  assert.deepEqual(errors.sort(), [
    ["apps/vencord/plugin/draft.tsx", 1, "TS2322"],
    [file, 2, "TS2305"], [file, 4, "TS2322"], [file, 5, "TS2322"], [file, 6, "TS2345"],
    ["apps/vencord/plugin/nested/unused.ts", 1, "TS2322"]
  ], stdout);
  assert.notEqual(status, 0);
});
