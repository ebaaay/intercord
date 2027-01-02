import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {request as httpsRequest} from "node:https";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {Worker} from "node:worker_threads";
import {acceptanceTarget, client, loadDesktop} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {memberMessages} from "../../../apps/vencord/fixtures/messageAcceptance.mjs";
import {callback} from "../../../services/identity/test/productPeer.mjs";
import {repository} from "../lib/config.mjs";
import {run, start} from "../lib/exec.mjs";
import {openFront} from "../lib/front.mjs";
import {findLeaks} from "../lib/leaks.mjs";
import {openLine, proxyRequest} from "../lib/operator.mjs";
import {startVoice} from "../lib/voice.mjs";
import {linkedSite} from "./linked-site.mjs";

const {address, origin, id} = acceptanceTarget;
const host = new URL(origin).hostname;
const issuerHost = "id.intercord.test";
const policy = "/v1/communities/" + id;
export const neighbour = {name: "Fixture Garden", domain: "garden.intercord.test", origin: "https://garden.intercord.test",
  communityId: "0194ad36-298f-7b7a-aee5-a860e50fef24"};

// Discord must receive this issuer callback. Search every other field, including other redirect_uri values.
function oauthTraffic([method, path, headers, tails, body]) {
  const [route, query] = path.split("?", 2);
  const redirect = "redirect_uri=" + encodeURIComponent("https://" + issuerHost + callback);
  const removeRedirect = fields => fields?.split("&").filter(field => field !== redirect).join("&");
  // The simulated browser says with headers of its own who approves. Discord never gets those.
  const sent = headers.filter((_, index) => !headers[index - index % 2].startsWith("x-fixture-"));
  return [method, route === "/api/oauth2/authorize" ? route + "?" + removeRedirect(query) : path, sent, tails,
    route === "/api/oauth2/token" ? removeRedirect(body) : body];
}

// The real picture service, one process for each connection as systemd starts it. Its sandbox is not part of this.
async function mediaService(directory, cleanup) {
  const target = join(directory, "media"), path = join(directory, "media.sock");
  await run("cargo", ["build", "--locked", "--quiet", "--manifest-path", "services/media/Cargo.toml", "--target-dir", target], {cwd: repository});
  const server = createServer({allowHalfOpen: true}, socket => {
    const child = spawn(join(target, "debug", "intercord-media"), {env: {}, stdio: ["pipe", "pipe", "ignore"]});
    for (const stream of [socket, child.stdin]) stream.on("error", () => {});
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  await once(server.listen(path), "listening");
  cleanup.push(() => server.close());
  return path;
}

async function gateway(directory, publicKey, cleanup, twoCommunities, media, voice, unfurl) {
  const key = join(directory, "public");
  await writeFile(key, publicKey, {mode: 0o400});
  const child = start("cargo", ["test", "--locked", "--manifest-path", "services/storage-mongo/Cargo.toml", "--test", "port", "--",
    "--ignored", "--exact", "desktop::supervisor::gateway", "--nocapture"], {
    cwd: repository, env: {...process.env, INTERCORD_TEST_RUNNER: "client-harness", INTERCORD_HARNESS_ID_KEY: key,
      ...twoCommunities && {INTERCORD_HARNESS_TWO_COMMUNITIES: "1"}, ...media && {INTERCORD_HARNESS_MEDIA_SOCKET: media}, ...voice && {INTERCORD_HARNESS_VOICE: voice.work},
      ...unfurl && {INTERCORD_HARNESS_UNFURL_SOCKET: unfurl}}, stdio: ["pipe", "pipe", "inherit"]
  });
  const closed = once(child, "close");
  cleanup.push(async () => {
    child.stdin.end();
    const [status] = await closed;
    assert.equal(status, 0, "Member gateway fixture failed");
  });
  const output = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  async function read(prefix) {
    for (;;) {
      const {done, value} = await output.next();
      if (done) throw new Error("Member gateway fixture stopped before answering");
      const start = value.indexOf(prefix);
      if (start !== -1) return value.slice(start + prefix.length);
    }
  }
  const ports = async () => {
    const values = (await read("harness-gateway ")).split(" ").map(Number).slice(0, twoCommunities ? 2 : 1);
    assert.ok(values.length === (twoCommunities ? 2 : 1) &&
      values.every(port => Number.isInteger(port) && port > 0 && port <= 65535), "Invalid fixture gateway ports");
    return values;
  };
  async function command(name, prefix) {
    child.stdin.write(name + "\n");
    return JSON.parse(await read(prefix));
  }
  return {ports: await ports(), moderationAudit: () => command("moderation-audit", "harness-audit "),
    auditLog: () => command("audit-log", "harness-audit-log "),
    collectionsWith: text => command("collections-with " + text, "harness-collections-with "),
    mediaAudit: () => command("media-audit", "harness-media "),
    communityState: () => command("community-state", "harness-community-state "),
    verify: () => command("verify", "harness-verify "),
    forumCounts: () => command("forum-counts", "harness-forum-counts "),
    ownershipState: (pinProofs = false) => command(pinProofs ? "pin-ownership-proofs" : "ownership-state", "harness-ownership-state "),
    async restart(command) {
      child.stdin.write(command + "\n");
      return ports();
    }};
}

function issuerLine(peer) {
  const received = [];
  return {host: issuerHost, received, async request(_via, path, {method, headers, raw, body}) {
    const record = {path, method, raw, body: body?.toString()};
    received.push(record);
    const response = await proxyRequest(httpsRequest, {port: peer.port, servername: issuerHost, ca: peer.ca,
      path, method, headers: {...headers, host: issuerHost}}, body);
    record.status = response.status;
    return response;
  }};
}

export async function startMemberOperator(_host, {assets, build, extraPeople, twoCommunities, pictures, tones, links}) {
  assert.ok(process.env.INTERCORD_TEST_MONGOD, "Set INTERCORD_TEST_MONGOD to the pinned MongoDB executable");
  const directory = await mkdtemp(join(tmpdir(), "ic-member-harness-"));
  const cleanup = [() => rm(directory, {recursive: true, force: true})];
  async function stop() {
    let failed = false;
    for (const close of cleanup.reverse()) await Promise.resolve().then(close).catch(() => { failed = true; });
    assert.ok(!failed, "Member fixture cleanup failed");
  }
  try {
    const worker = new Worker(new URL("issuer.mjs", import.meta.url), {workerData: {extraPeople, neighbour: twoCommunities && neighbour}});
    cleanup.push(() => worker.terminate());
    async function call(command, fields) {
      const answer = once(worker, "message", {signal: AbortSignal.timeout(30_000)});
      worker.postMessage({command, ...fields});
      const [{failed, result}] = await answer;
      assert.ok(!failed, "The simulated browser or issuer fixture failed");
      return result;
    }
    const [peer] = await once(worker, "message", {signal: AbortSignal.timeout(20_000)});
    cleanup.push(() => call("close"));
    const mediaSocket = pictures && await mediaService(directory, cleanup);
    // The gateway and the voice service use keys that belong together.
    const voice = tones && await startVoice(tones);
    if (voice) cleanup.push(voice.stop);
    const linked = links && await linkedSite(directory, cleanup, links);
    const backend = await gateway(directory, peer.publicKey, cleanup, twoCommunities, mediaSocket, voice, linked?.socket);
    const line = openLine(backend.ports[0], host);
    const peers = twoCommunities ? [{...openLine(backend.ports[1], neighbour.domain), host: neighbour.domain,
      address: neighbour.domain + "/retro", pinName: neighbour.name}] : [];
    const issuer = issuerLine(peer);
    let restarting, crashed = false;
    const operator = {...line, host, address, issuer, stop, peers, voice, pinName: twoCommunities ? "Retro Games" : undefined,
      // After a crash the web server in front still answers, and has nobody to ask.
      request: (...args) => restarting && !crashed ? restarting.then(() => line.request(...args)) : line.request(...args).catch(error => {
        if (crashed) return new Response(null, {status: 502});
        throw error;
      }),
      desktopSockets: (via = "desktop") => line.sockets.filter((_, index) => line.connections[index].via === via)
    };
    async function readyGateway() {
      const ready = AbortSignal.timeout(20_000);
      for (;;) {
        const res = await line.request("check", policy);
        await res.body.cancel();
        if (res.ok) break;
        assert.equal(res.status, 503, `Member discovery returned ${res.status}`);
        await delay(50, undefined, {signal: ready});
      }
    }
    await readyGateway();

    const ca = await readFile(join(build, "ca.crt"), "utf8");
    const front = await openFront({path: {port: 0, host: "127.0.0.1"}, tls: {
      key: await readFile(join(build, "server.key")), cert: await readFile(join(build, "server.crt"))
    }, assets, operators: [operator], via: "fixture owner", faults: {}, activity() {}, violation() {}});
    cleanup.push(() => front.close());
    const native = await loadDesktop({gateway: {ca, port: front.port}, issuer: peer, pair: code => call("pair", {code, actor: "alice"})});
    let owner = await client(native, 0, undefined, undefined, undefined, undefined, pictures);
    cleanup.push(owner.close);
    const directoryData = new Set();
    const rememberDirectory = directory => {
      for (const {id, name, topic} of [...directory.channels, ...directory.categories]) {
        for (const value of [id, name, topic]) if (value) directoryData.add(value);
      }
      return directory;
    };
    const openMember = async (actor = "bob", expectedMember, inactive = false) => {
      const native = await loadDesktop({gateway: {ca, port: front.port}, issuer: peer, pair: code => call("pair", {code, actor})});
      const {communityIcon} = await (await line.request("check", policy)).json();
      const member = await client(native, actor === "bob" ? 1 : 2, expectedMember, undefined, undefined, inactive, pictures, communityIcon?.hash);
      cleanup.push(member.close);
      return member;
    };
    const create = async name => {
      const {state, channel} = await owner.change({action: "create", channel: {name, type: "text", parent: null}});
      assert.equal(state, "saved", "Member fixture could not create a channel");
      return channel;
    };
    const second = await create("arcade-fixture");
    const hiddenName = "crew-only-fixture";
    const hidden = await create(hiddenName);
    async function deny(channel, from, to) {
      const rule = deny => ({allow: "0", deny});
      const result = await owner.change({action: "permissions", id: channel, changes: [{type: "role", id: "everyone",
        from: rule(from), to: rule(to)}]});
      assert.deepEqual(result, {state: "saved", channel}, "The host must save the fixture channel's deny rule");
    }
    await deny(hidden, "0", "1024");
    // The owner's native client learned its channel list before the fixture created these rooms.
    await owner.directory();
    const seen = new Set();
    function messages(channel, actor = owner) {
      const actions = memberMessages(actor, channel);
      const remember = message => { seen.add(message.id); return message; };
      return {...actions, async post(content) {
        const result = await actions.post(content);
        return result.rateLimited ? result : remember(result);
      }, async history() {
        const {messages} = await actions.history();
        return messages.map(remember);
      }};
    }
    const forumData = new Set();
    const media = new Set();
    return {...operator, linked, get owner() { return owner; }, second, hidden, hiddenName, openMember, rememberDirectory, ownershipState: backend.ownershipState,
      moderationAudit: backend.moderationAudit, forumCounts: backend.forumCounts,
      communityState: backend.communityState, verify: backend.verify,
      auditLog: backend.auditLog, collectionsWith: backend.collectionsWith,
      mediaAudit: backend.mediaAudit, rememberMedia: (...values) => values.forEach(value => media.add(value)),
      rememberForumData: (...values) => values.forEach(value => forumData.add(value)),
      // "restore" also saves a backup, removes the community and restores it before everything starts again.
      async restart(command = "restart") {
        const {name, membership: {direct}, communityIcon} = await (await line.request("check", policy)).json();
        restarting = backend.restart(command).then(async ([port, other]) => {
          line.setPort(port);
          peers[0]?.setPort(other);
          await readyGateway();
        });
        try {
          await restarting;
        } finally {
          restarting = undefined;
        }
        const member = owner.memberId;
        owner.close();
        owner = await client(native, 0, member, name, direct, undefined, pictures, communityIcon?.hash);
        cleanup.push(owner.close);
      },
      // Gateway, worker and database are killed, and everybody hears of it. Meanwhile the owner kicks this member.
      // Nobody signs in again here, also not the fixture owner.
      async crash(target) {
        crashed = true;
        try {
          const [port] = await backend.restart("crash " + target);
          line.setPort(port);
          await readyGateway();
        } finally {
          crashed = false;
        }
      },
      pair: (code, actor = "bob", index) => call("pair", {code, actor, index}),
      deny, messages, post: (channel, content) => messages(channel).post(content),
      async audit(sessions) {
        const {received, discordRequests, secrets} = await call("traffic");
        assert.ok(received.length && discordRequests.length && secrets.length, "The issuer and Discord peer must both record an OAuth exchange");
        const directory = await owner.directory();
        const data = [["host", host], ["community ID", id], ["community name", directory.name]];
        for (const value of directoryData) data.push(["earlier channel or category data", value]);
        for (const value of forumData) data.push(["forum data", value]);
        for (const value of media) data.push(["attachment filename or ID", value]);
        for (const {id, name, topic} of [...directory.channels, ...directory.categories, ...directory.members]) {
          data.push(["directory ID", id], ["directory name", name], ["channel topic", topic]);
        }
        for (const {id} of directory.roles) data.push(["role ID", id]);
        for (const {body, headers} of [line, ...peers].flatMap(peer => peer.received)) {
          // A new sticker is a form. Its words are remembered by the scenario, and the search below reads it as it is.
          const {content, proof, reason} = body && !headers["content-type"]?.startsWith("multipart/") ? JSON.parse(body) : {};
          data.push(["message", content], ["community proof", proof], ["moderation reason", reason],
            ["member bearer", headers.authorization?.split(" ")[1]]);
        }
        for (const channel of directory.channels) {
          if (!["forum", "voice", "stage"].includes(channel.type)) {
            for (const message of await messages(channel.id).history()) data.push(["message", message.content]);
          }
        }
        for (const message of seen) data.push(["message ID", message]);
        return findLeaks({operators: [operator, ...peers], data, sessions: [...sessions, {answered: discordRequests.map(oauthTraffic), frames: []}], assets,
          member: {issuer: {received: [...issuer.received, ...received]}, secrets}});
      }};
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
