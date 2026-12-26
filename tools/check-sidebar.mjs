import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import ts from "typescript";
import {groupMap} from "../apps/vencord/plugin/rail.ts";
import {serverViewLoaders, sidebarPatch} from "../apps/vencord/plugin/sidebarPatch.ts";

// Static structural checks only. Never execute the supplied Discord bundle.
// Discord loads the server sidebar from its own script, so accept several files.
const sources = process.argv.slice(2).map(file => readFileSync(file, "utf8"));
const [source] = sources;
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
const parse = text => ts.createSourceFile("web.js", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
function inOtherModule(marker, match) {
  const tree = parse(source);
  return moduleAt(tree, marker) !== moduleAt(tree, match);
}
const crossModule = intercordMatches === 1 && inOtherModule(rail, Math.max(0, rail - 12000) + matches[0].index);

// Vencord applies the patch in the modules that contain the marker. Compare
// them with the modules that contain the class, wherever Discord put either.
function offsets(text, pattern) {
  return [...text.matchAll(pattern)].map(match => match.index);
}
const {find, replacement} = sidebarPatch;
const vencordPattern = match => new RegExp(match.source.replaceAll("\\i", "[$\\w]+"), "g");
const classPattern = vencordPattern(replacement.match);
const markerPattern = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
const headerMarkers = new Set(), headerClasses = [];
for (const text of sources) {
  const markers = offsets(text, markerPattern), classes = offsets(text, classPattern);
  if (!markers.length && !classes.length) continue;
  const tree = parse(text);
  // Code outside a numbered module still counts, as one unnamed module per file.
  const owner = offset => moduleAt(tree, offset) ?? tree;
  for (const offset of markers) headerMarkers.add(owner(offset));
  for (const offset of classes) headerClasses.push(owner(offset));
}
const sidebarFound = headerMarkers.size + headerClasses.length > 0;
const sidebarPatched = headerMarkers.size === 1 && headerClasses.length === 1 && headerMarkers.has(headerClasses[0]);
// Opening before Discord's own server view relies on its loaders for both parts.
const loaders = match => sources.flatMap(text => [...text.matchAll(vencordPattern(match))]);
const sidebarLoaders = loaders(serverViewLoaders.sidebar);
const sidebarLoadable = sidebarPatched && sidebarLoaders.length === 1 && sidebarLoaders[0][2] === headerClasses[0].name?.text;
const channelLoadable = loaders(serverViewLoaders.channel).length === 1;
const checks = {
  sha256: createHash("sha256").update(source).digest("hex"),
  rail,
  intercordMatches,
  crossModule,
  sidebarMarkers: headerMarkers.size,
  sidebarClasses: headerClasses.length,
  sidebarPatched,
  sidebarLoadable,
  channelLoadable,
  aboveCandidate: /return\(.{0,150}?tutorialId:"friends-list".{0,650}?}\)}function/.test(source),
  aboveLegacyMarker: source.includes('tutorialId:"friends-list"'),
  directMessagesMarker: source.includes('tutorialId:"direct-messages"'),
  inListCandidate: nearby.includes(".getRoots()") && intercordMatches > 0,
  recentChannelLookup: source.includes("getMostRecentSelectedTextChannelId("),
  messageRowTypes: ["MESSAGE_GROUP_BLOCKED", "MESSAGE_GROUP_IGNORED", "THREAD_STARTER_MESSAGE"].filter(k => source.includes(k))
};
console.log(JSON.stringify(checks, null, 2));
if (!checks.inListCandidate || checks.intercordMatches !== 1) process.exitCode = 1;
else if (sidebarFound && !sidebarPatched) {
  console.error("The server sidebar marker and class are not in one module, so communities cannot open.");
  process.exitCode = 1;
}
else if (sidebarFound && !(sidebarLoadable && channelLoadable)) {
  console.error("Discord's loaders for the server view were not found, so communities cannot open from Friends.");
  process.exitCode = 1;
}
else if (crossModule) {
  console.error("Inconclusive. The marker and the list appear to be in different modules, where the patch would not apply.");
  process.exitCode = 2;
}
else if (!sidebarFound) {
  console.error("Inconclusive. No supplied file contains the server sidebar. Add the script that Discord loads when a server opens.");
  process.exitCode = 2;
}
