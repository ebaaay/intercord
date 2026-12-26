import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {checkPolicy} from "./pr-policy.mjs";

const template = await readFile(new URL("./PULL_REQUEST_TEMPLATE.md", import.meta.url), "utf8");
const body = template
  .replace("## Agreed change", "## Agreed change\n\nCloses #17")
  .replace("| | |", "| npm test | 25 passed |")
  .replace("## AI assistance", "## AI assistance\n\nNone");
const pr = {number: 20, user: {login: "author", type: "User"}, author_association: "CONTRIBUTOR", body};
const ready = {state: "open", labels: [{name: "ready for PR"}]};
const docs = {...pr, changed_files: 1, body: body.replace("Closes #17", "Factual docs correction\n> Node 16 is supported.")};

function api(routes = {}) {
  return async path => {
    assert.ok(Object.hasOwn(routes, path), "Unexpected GitHub request " + path);
    return routes[path];
  };
}

test("the untouched template and HTML comments provide no issue, evidence or disclosure", async () => {
  const errors = await checkPolicy({...pr, body: template + "\n<!--\n" + body + "\n-->"}, api());
  assert.equal(errors.length, 3);
  assert.equal((await checkPolicy({...pr, body: null}, api())).length, 3);
});

test("accept the filled template with a real issue and either form of disclosure", async () => {
  for (const statement of ["None", "Codex proposed tests. I checked the assertions and ran the suite."]) {
    const text = body.replace("\nNone", "\n" + statement).replace(/\r?\n/g, "\r\n");
    assert.deepEqual(await checkPolicy({...pr, body: text}, api({"issues/17": ready})), []);
  }
});

test("ignore unrelated sections, placeholders and incomplete evidence rows", async () => {
  const owner = {...pr, author_association: "OWNER"};
  for (const value of ["", "TBD", "Codex", "- [x] Checked"]) {
    const text = body.replace("\nNone", "\n" + value).replace("## Third-party material", "## Third-party material\n\nLibrary from upstream");
    const errors = await checkPolicy({...owner, body: text}, api());
    assert.match(errors.join(), /AI assistance/);
  }
  for (const row of ["| | passed |", "| npm test | |", "| npm test | Pending |", "| TODO | ... |"]) {
    const errors = await checkPolicy({...owner, body: body.replace("| npm test | 25 passed |", row)}, api());
    assert.match(errors.join(), /Verification/);
  }
});

test("fenced text neither ends a section nor counts as evidence or a statement", async () => {
  const owner = {...pr, author_association: "OWNER"};
  const table = "| Check or manual step | Observed result |\n| --- | --- |\n| npm test | 25 passed |";
  assert.ok(body.includes(table));
  for (const [open, close] of [["```sh", "```"], ["~~~", "~~~~"], ["````md\n```\n~~~", "````"], ["    ```sh", "    ```"]]) {
    const fenced = text => open + "\n" + text + "\n" + close;
    const before = body.replace(table, fenced("# client suite\n## AI assistance\nnpm test") + "\n\n" + table);
    assert.deepEqual(await checkPolicy({...owner, body: before}, api()), []);
    const after = body.replace("\nNone", "\nNone\n" + fenced("# output"));
    assert.deepEqual(await checkPolicy({...owner, body: after}, api()), []);

    const evidence = await checkPolicy({...owner, body: body.replace(table, fenced(table))}, api());
    assert.match(evidence.join(), /^Fill in the check/);
    const statement = await checkPolicy({...owner, body: body.replace("\nNone", "\n" + fenced("Codex proposed tests."))}, api());
    assert.match(statement.join(), /^Under "AI assistance"/);
    const link = await checkPolicy({...pr, body: body.replace("Closes #17", fenced("Closes #17"))}, api());
    assert.match(link.join(), /^Under "Agreed change"/);
  }
});

test("fence marks indented as code do not hide the rest of the description", async () => {
  const owner = {...pr, author_association: "OWNER"};
  const indented = body.replace("\n## Verification", "\n    ```\n\n## Verification");
  assert.notEqual(indented, body);
  assert.deepEqual(await checkPolicy({...owner, body: indented}, api()), []);
});

test("require an open ready issue, never another PR, a foreign link or a hidden reference", async () => {
  for (const issue of [{...ready, state: "closed"}, {...ready, pull_request: {}}, {...ready, labels: []}]) {
    const errors = await checkPolicy(pr, api({"issues/17": issue}));
    assert.match(errors.join(), /ready for PR/);
  }
  for (const line of ["Closes other/repo#17", "<!-- Closes #17 -->", "", "See #17"]) {
    const errors = await checkPolicy({...pr, body: body.replace("Closes #17", line)}, api());
    assert.match(errors.join(), /Closes/);
  }
  await assert.rejects(checkPolicy(pr, async () => { throw new Error("HTTP 404"); }), /HTTP 404/);
});

test("only the owner and writers can omit the issue on a code PR", async () => {
  const change = {...pr, body: body.replace("Closes #17", "Update tests")};
  assert.deepEqual(await checkPolicy({...change, author_association: "OWNER"}, api()), []);
  for (const permission of ["admin", "maintain", "write", "triage", "read"]) {
    const get = api({"collaborators/author/permission": {permission}});
    const errors = await checkPolicy({...change, author_association: "MEMBER"}, get);
    assert.equal(errors.length, ["triage", "read"].includes(permission) ? 1 : 0);
  }
  const blank = await checkPolicy({...change, author_association: "OWNER", body: ""}, api());
  assert.equal(blank.length, 2);
});

test("only Dependabot automation takes the separate review path", async () => {
  const bot = {...pr, body: "", user: {type: "Bot", login: "dependabot[bot]"}};
  assert.deepEqual(await checkPolicy(bot, api()), []);
  assert.equal((await checkPolicy({...bot, user: {type: "Bot", login: "another[bot]"}}, api())).length, 3);
});

test("direct corrections need a quote, Markdown files and all ordinary evidence", async () => {
  const get = api({"pulls/20/files?per_page=100&page=1": [{filename: "docs/setup.md"}]});
  assert.deepEqual(await checkPolicy(docs, get), []);
  const text = docs.body.replace("> ", "").replace("\nNone", "").replace("25 passed", "");
  assert.equal((await checkPolicy({...docs, body: text}, get)).length, 3);
});

test("reject hidden code changes, renames and truncated file lists on subsequent pages", async () => {
  const first = Array(100).fill({filename: "README.md"});
  for (const files of [[], [{filename: "src/app.ts"}], [{filename: ".github/instructions.md"}],
    [{filename: "docs/file.md", previous_filename: "src/app.ts"}]]) {
    const get = api({"pulls/20/files?per_page=100&page=1": first, "pulls/20/files?per_page=100&page=2": files});
    const errors = await checkPolicy({...docs, changed_files: 101}, get);
    assert.match(errors.join(), /Markdown/);
  }
});

test("storage changes run the MongoDB adapter checks on pull requests and main", async () => {
  const workflow = await readFile(new URL("./workflows/mongo-integration.yml", import.meta.url), "utf8");
  const triggers = workflow.slice(0, workflow.indexOf("\npermissions:")).split(/^  (?=pull_request:|push:)/m).slice(1);
  assert.equal(triggers.length, 2);
  for (const trigger of triggers) assert.match(trigger, /^ {6}- services\/storage\/\*\*$/m);
});
