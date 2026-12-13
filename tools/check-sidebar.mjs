import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {groupMap} from "../apps/vencord/plugin/rail.ts";

// Static structural checks only. Never execute the supplied Discord bundle.
const source = readFileSync(process.argv[2], "utf8");
const rail = source.indexOf(".setGuildsTree(");
const nearby = rail < 0 ? "" : source.slice(Math.max(0, rail - 12000), rail + 12000);
const checks = {
  sha256: createHash("sha256").update(source).digest("hex"),
  rail,
  intercordMatches: nearby.match(new RegExp(groupMap, "g"))?.length ?? 0,
  aboveCandidate: /return\(.{0,150}?tutorialId:"friends-list".{0,650}?}\)}function/.test(source),
  aboveLegacyMarker: source.includes('tutorialId:"friends-list"'),
  directMessagesMarker: source.includes('tutorialId:"direct-messages"'),
  inListCandidate: nearby.includes(".getRoots()") &&
    /gap:"xs",children:[$\w]+\.map\(.{0,50}\.length\)/.test(nearby),
  recentChannelLookup: source.includes("getMostRecentSelectedTextChannelId("),
  messageRowTypes: ["MESSAGE_GROUP_BLOCKED", "MESSAGE_GROUP_IGNORED", "THREAD_STARTER_MESSAGE"].filter(k => source.includes(k))
};
console.log(JSON.stringify(checks, null, 2));
if (!checks.inListCandidate || checks.intercordMatches !== 1) process.exitCode = 1;
