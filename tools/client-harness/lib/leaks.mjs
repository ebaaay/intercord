import {account} from "./discord.mjs";
import {names} from "./session.mjs";
import {leaks as nestedLeaks} from "../../../services/storage-mongo/tests/port/hostProxy.mjs";

// Every string in a record on its own. Encoding the whole record would escape a body a second time.
function strings(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]) : [];
}

function decodeUrl(text) {
  try {
    return text.includes("%") ? [decodeURIComponent(text)] : [];
  } catch {
    return [];
  }
}

// A slash can belong to base64 or separate the parts of a path, so try every stretch between slashes.
function stretches(run) {
  const parts = run.split("/");
  if (parts.length > 16) return [run, ...parts];
  return parts.flatMap((_, from) => parts.slice(from).map((_, count) => parts.slice(from, from + count + 1).join("/")));
}

function decodeBase64(text) {
  const runs = [...text.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)].flatMap(([run]) => stretches(run)).filter(run => run.length >= 16);
  return runs.map(run => Buffer.from(run, "base64").toString()).filter(decoded => !decoded.includes("\ufffd"));
}

// Digits before the text can move it by half a byte.
function decodeHex(text) {
  const runs = [...text.matchAll(/[0-9A-Fa-f]{16,}/g)].flatMap(([run]) => [run, run.slice(1)]);
  return runs.map(run => Buffer.from(run, "hex").toString()).filter(decoded => !decoded.includes("\ufffd"));
}

// Also what a URL, base64 or hex text says. Copies that are compressed, encrypted or spread over several
// messages, headers or requests would not be found.
function readable(record) {
  const texts = strings(record);
  const plain = [...texts, ...texts.flatMap(decodeUrl)];
  const decoded = plain.flatMap(text => [...decodeBase64(text), ...decodeHex(text)]);
  return [...new Set([...plain, ...decoded, ...decoded.flatMap(decodeUrl)])].join("\n");
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Short values such as "ren" are parts of ordinary words, so all values must stand alone.
function matcher(value) {
  const forms = [...new Set([value, JSON.stringify(value).slice(1, -1)])].map(escape);
  return new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${forms.join("|")})(?![\\p{L}\\p{N}_-])`, "u");
}

function search(records, secrets, label, redact) {
  const patterns = secrets.filter(([, value]) => value).map(([name, value]) => [name, matcher(value)]);
  return records.flatMap(record => {
    const text = readable(record);
    return patterns.filter(([, pattern]) => pattern.test(text)).map(([name]) => redact ? label : `${label}: ${name} in ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  });
}

// What an operator stores: names, topics and IDs of its community, channels, categories, roles and members,
// and every message with its ID.
export async function operatorData(operator) {
  const community = await operator.community();
  const guild = await operator.guild();
  const data = [["host", operator.host], ["guest token", operator.token], ["community ID", community], ["community name", guild.name], ["guild ID", guild.id]];
  for (const channel of guild.channels) {
    data.push([`channel name ${channel.name}`, channel.name], [`channel ID of ${channel.name}`, channel.id], [`channel ID of ${channel.name}`, channel.intercord_id], [`topic of ${channel.name}`, channel.topic]);
    if (channel.type === 4) continue;
    for (const message of await operator.history(channel.id)) {
      data.push([`message ID ${message.intercord_id}`, message.intercord_id], [`message ID ${message.id}`, message.id], [`message "${message.content}"`, message.content]);
    }
  }
  for (const {user} of guild.members) data.push([`member name ${user.global_name}`, user.global_name], [`member ID of ${user.global_name}`, user.id],
    [`member ID of ${user.global_name}`, user.username]);
  for (const role of guild.roles) data.push([`role ID of ${role.name}`, role.id]);
  // Includes messages that were edited or deleted later.
  for (const {body} of operator.received) {
    const content = body && JSON.parse(body).content;
    if (content) data.push([`message "${content}"`, content]);
  }
  return data;
}

// A member proof carries the Discord user ID by design. Discord OAuth's separate credentials may never reach the host.
export function findLeaks({operators, data, sessions, assets, member}) {
  const secrets = [...new Map([...data, ...names.map(name => ["pin name", name])].map(entry => [entry.join("\0"), entry])).values()];
  const discord = [["Discord token", account.token], ["Discord cookie", account.cookie],
    ["Discord email", account.email], ["Discord username", account.username], ...member ? [] : [["Discord user ID", account.id]]];
  const problems = [
    ...operators.flatMap(({host, received, connections}) => search([...received, ...connections], discord, "Discord data at " + host, member)),
    ...sessions.flatMap(({answered, frames}) => [
      ...search(answered, secrets, "Operator data in a Discord request", member),
      ...search(frames, secrets, "Operator data in a Gateway frame", member)
    ]),
    ...search(assets.requests, secrets, "Operator data in an asset request", member)
  ];
  if (member) {
    problems.push(...search(member.issuer.received, discord, "Discord client data at the sign-in service", true));
    const hostTraffic = operators.flatMap(({received, connections}) => [...received, ...connections].map(readable));
    if (nestedLeaks(hostTraffic, member.secrets)) problems.push("OAuth data at the community host");
  }
  return member ? [...new Set(problems)] : problems;
}
