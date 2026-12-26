// Proves that the check still fails on the mistakes it exists for. Needs one earlier `npm run typecheck:plugin`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("check.mjs", import.meta.url));
const plugin = fileURLToPath(new URL("../../apps/vencord/plugin", import.meta.url));

test("reports a missing export, a wrong prop and a wrong argument type", t => {
  const copy = mkdtempSync(join(tmpdir(), "intercord-types-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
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
  const { status, stdout } = spawnSync(process.execPath, [check, copy], { encoding: "utf8" });
  const errors = [...stdout.matchAll(/^(\S+)\((\d+),\d+\): error (TS\d+)/gm)].map(([, file, line, code]) => [file, Number(line), code]);
  const file = "apps/vencord/plugin/mistakes.tsx";
  assert.deepEqual(errors, [[file, 2, "TS2305"], [file, 4, "TS2322"], [file, 5, "TS2322"], [file, 6, "TS2345"]], stdout);
  assert.notEqual(status, 0);
});
