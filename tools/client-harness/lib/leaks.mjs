import {account} from "./discord.mjs";
import {names} from "./session.mjs";

// Every string in a record on its own. Encoding the whole record would escape a body a second time.
function strings(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]) : [];
}

function search(records, secrets, label) {
  const found = [];
  for (const record of records) {
    const text = strings(record).join("\n");
    for (const [name, value] of Object.entries(secrets)) {
      if (value && [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)].some(form => text.includes(form))) {
        found.push(`${label}: ${name} in ${text.slice(0, 160)}`);
      }
    }
  }
  return found;
}

// The guest lab has no reason to learn who the user is. A member session will send the Discord user ID
// on purpose, so a member scenario needs its own rule for that one value.
// Plain, URL-encoded and JSON-escaped text only. Compressed or base64 copies would not be found.
export function findLeaks({operators, communities, sessions, assets}) {
  const written = operators.flatMap(({received}) => received.filter(({body}) => body).map(({body}) => JSON.parse(body).content)).filter(Boolean);
  const operatorData = Object.fromEntries([
    ...operators.flatMap(({host, token}) => [["operator host " + host, host], ["operator token", token]]),
    ...communities.map(id => ["community ID", id]), ...names.map(name => ["community name", name]),
    ...written.map(text => [`message "${text}"`, text])
  ]);
  return [
    ...operators.flatMap(({host, received}) => search(received, {
      "Discord token": account.token, "Discord cookie": account.cookie, "Discord user ID": account.id,
      "Discord email": account.email, "Discord username": account.username
    }, "Discord data at " + host)),
    ...sessions.flatMap(({answered, frames}) => [
      ...search(answered, operatorData, "Operator data in a Discord request"),
      ...search(frames, operatorData, "Operator data in a Gateway frame")
    ]),
    ...search(assets.requests, operatorData, "Operator data in an asset request")
  ];
}
