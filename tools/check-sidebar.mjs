import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import ts from "typescript";
import {groupMap} from "../apps/vencord/plugin/rail.ts";

// Static structural checks only. Never execute the supplied Discord bundle.
const source = readFileSync(process.argv[2], "utf8");
const rail = source.indexOf(".setGuildsTree(");
const nearby = rail < 0 ? "" : source.slice(Math.max(0, rail - 12000), rail + 12000);
const matches = [...nearby.matchAll(new RegExp(groupMap, "g"))];
const intercordMatches = matches.length;
// Vencord patches one webpack module at a time. Parse the bundle to find the
// outermost numbered function around each offset. Parsing never executes it.
function moduleAt(tree, offset) {
  let found;
  (function visit(node) {
    if (offset < node.pos || offset >= node.end) return;
    const factory = ts.isPropertyAssignment(node) ? node.initializer : node;
    if (node.name && /^\d+$/.test(node.name.text) && (ts.isMethodDeclaration(factory) ||
      ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) found = node;
    else ts.forEachChild(node, visit);
  })(tree);
  return found;
}
function inOtherModule(marker, match) {
  const tree = ts.createSourceFile("web.js", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  return moduleAt(tree, marker) !== moduleAt(tree, match);
}
const crossModule = intercordMatches === 1 && inOtherModule(rail, Math.max(0, rail - 12000) + matches[0].index);
const checks = {
  sha256: createHash("sha256").update(source).digest("hex"),
  rail,
  intercordMatches,
  crossModule,
  aboveCandidate: /return\(.{0,150}?tutorialId:"friends-list".{0,650}?}\)}function/.test(source),
  aboveLegacyMarker: source.includes('tutorialId:"friends-list"'),
  directMessagesMarker: source.includes('tutorialId:"direct-messages"'),
  inListCandidate: nearby.includes(".getRoots()") && intercordMatches > 0,
  recentChannelLookup: source.includes("getMostRecentSelectedTextChannelId("),
  messageRowTypes: ["MESSAGE_GROUP_BLOCKED", "MESSAGE_GROUP_IGNORED", "THREAD_STARTER_MESSAGE"].filter(k => source.includes(k))
};
console.log(JSON.stringify(checks, null, 2));
if (!checks.inListCandidate || checks.intercordMatches !== 1) process.exitCode = 1;
else if (crossModule) {
  console.error("Inconclusive. The marker and the list appear to be in different modules, where the patch would not apply.");
  process.exitCode = 2;
}
