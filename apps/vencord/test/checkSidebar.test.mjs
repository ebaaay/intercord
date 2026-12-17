import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../../../tools/check-sidebar.mjs", import.meta.url));
const bare = '({gap:"xs",children:items.map((item,i)=>render(item,i,items.length))});';
const wrapped = '({gap:"xs",children:Vencord.Api.ServerList.renderAll(Vencord.Api.ServerList.ServerListRenderPosition.In).concat(items.map((item,i)=>render(item,i,items.length)))});';

for (const [label, lists, matches] of [
    ["accepts a bare list", [bare], 1],
    ["accepts a ServerListAPI-wrapped list", [wrapped], 1],
    ["rejects an absent list", ['({gap:"xs",children:[]});'], 0],
    ["rejects duplicate lists even if one is wrapped", [bare, wrapped], 2]
]) {
    test("the static sidebar check " + label, t => {
        const directory = mkdtempSync(join(tmpdir(), "intercord-sidebar-"));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const file = join(directory, "web.js");
        writeFileSync(file, [
            'throw new Error("The sidebar checker must not execute the bundle");',
            "sidebar.setGuildsTree(tree.getRoots());",
            ...lists,
            ""
        ].join("\n"));

        const result = spawnSync(process.execPath, [checker, file], { encoding: "utf8" });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        const report = JSON.parse(result.stdout);
        assert.equal(report.intercordMatches, matches);
        assert.equal(report.inListCandidate, matches > 0);
        assert.equal(result.status, matches === 1 ? 0 : 1);
    });
}
