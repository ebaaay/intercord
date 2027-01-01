// Runs the repository's real gateway as a disposable operator with its own store and guest token.
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {request as httpRequest} from "node:http";
import {createServer as createTlsServer} from "node:https";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {Readable} from "node:stream";
import {buffer} from "node:stream/consumers";
import {pipeline} from "node:stream/promises";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {hostHeaders} from "../../../services/storage-mongo/tests/port/hostProxy.mjs";
import {repository} from "./config.mjs";
import {gatewayStage} from "./diagnose.mjs";
import {run, start} from "./exec.mjs";

const script = "tools/client-harness/lib/gateway.exs";

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const {port} = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
}

// Every header line and trailer as it came. Node's own headers object drops some duplicates.
export function headerPairs({rawHeaders, rawTrailers}) {
  return [rawHeaders, rawTrailers].flatMap(list => list.flatMap((name, index) => index % 2 ? [] : [[name.toLowerCase(), list[index + 1]]]));
}

export async function proxyRequest(connect, options, body) {
  // The front strips framing headers, and Node does not frame a DELETE body by itself.
  const headers = {...options.headers, ...body !== undefined && {"content-length": Buffer.byteLength(body)}};
  const req = connect({host: "127.0.0.1", agent: false, signal: AbortSignal.timeout(15_000), ...options, headers});
  req.end(body);
  const [res] = await once(req, "response");
  const bytes = await buffer(res);
  return new Response(bytes.length ? bytes : null, {status: res.statusCode, headers: res.headers});
}

// The members of a community share one guild snapshot at a time, so a client waits for the time that the host names.
export async function readJson(ask, path) {
  for (let tries = 1; ; tries++) {
    const response = await ask();
    if (response.status === 200) return response.json();
    // Any other answer may have no JSON, so its body is not read.
    if (response.status !== 429 || tries === 5) throw new Error(`${path} answered ${response.status}`);
    await delay((await response.json()).retry_after * 1000);
  }
}

// The only way to the gateway on this port. It records what a client sent before passing it on. headers are the
// ones the gateway gets, raw all that the client sent, for a client that connects by itself.
export function openLine(port, memberHost) {
  const received = [], sockets = [], connections = [], events = [];
  let sequence = 0;
  return {
    received, sockets, connections, events,
    setPort(next) { port = next; },
    async request(via, path, {method = "GET", headers = {}, raw = [], body, signal = AbortSignal.timeout(15_000)} = {}) {
      // Record before sending, including requests the gateway rejects.
      const record = {at: Date.now(), via, method, path, headers, raw, body: body?.toString(), status: "no answer"};
      received.push(record);
      const response = memberHost
        ? await proxyRequest(httpRequest, {port, path, method, headers: {...headers, ...hostHeaders(memberHost)}}, body)
        : await fetch(`http://127.0.0.1:${port}${path}`, {method, headers, body, redirect: "error", signal});
      record.answered = ++sequence;
      if (memberHost && response.ok && method === "GET" && path.split("?")[0].endsWith("/directory")) {
        const answer = await response.clone().json();
        record.directoryDigests = answer.digests ?? (answer.unchanged === true ? new URLSearchParams(path.split("?")[1]).get("known") : undefined);
      }
      record.status = response.status;
      return response;
    },
    // messages is what the client sent over it. front.mjs adds pings, pongs and close reasons, which stay there.
    socket(path, {via = "desktop", raw = [], messages = []} = {}) {
      connections.push({via, path, raw, messages});
      const url = `ws://127.0.0.1:${port}${path}`;
      const authorization = raw.find(([name]) => name === "authorization")?.[1];
      const headers = {...hostHeaders(memberHost), ...authorization && {authorization}};
      const socket = memberHost ? new WebSocket(url, {headers}) : new globalThis.WebSocket(url);
      sockets.push(socket);
      socket.addEventListener("message", ({data}) => events.push({at: Date.now(), sequence: ++sequence, requests: received.length, via, ...JSON.parse(data)}));
      const send = socket.send.bind(socket);
      socket.send = data => {
        messages.push(data);
        send(data);
      };
      return socket;
    }
  };
}

export async function startOperator(host) {
  const directory = await mkdtemp(join(tmpdir(), "intercord-harness-"));
  const token = randomBytes(32).toString("hex");
  const port = await freePort();
  const env = {
    ...process.env, MIX_ENV: "prod", PORT: String(port), INTERCORD_ORIGIN: "https://" + host,
    INTERCORD_LAB_PATH: join(directory, "chat.dets"), INTERCORD_LAB_TOKEN: token
  };
  delete env.INTERCORD_RETRO_ROLES_PATH;
  let front;
  let halt = async () => {};
  let log = "";
  let running = false;

  async function boot() {
    const child = start("elixir", [script], {cwd: repository, env, stdio: ["pipe", "pipe", "pipe"]});
    const stopped = new Promise(resolve => child.once("close", resolve));
    log = "";
    running = true;
    child.once("close", () => { running = false; });
    child.stderr.on("data", chunk => { log = (log + chunk).slice(-4000); });
    halt = async () => {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped;
      clearTimeout(timeout);
    };
    const lines = createInterface({input: child.stdout});
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`The gateway did not start in 120 seconds. ${gatewayStage(log)}`)), 120_000);
      child.once("error", reject);
      child.once("close", () => reject(new Error(`The gateway process stopped early. Run npm run setup. ${gatewayStage(log)}`)));
      lines.on("line", line => {
        log = (log + line + "\n").slice(-4000);
        if (!line.includes("harness-ready")) return;
        clearTimeout(timeout);
        resolve();
      });
    });
    const answer = await probe();
    if (answer !== "answers") throw new Error(`The gateway process is up, but its port ${port} ${answer}. ${gatewayStage(log)}`);
  }

  async function probe() {
    try {
      const {status} = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(15_000)});
      return status === 200 ? "answers" : "answers with " + status;
    } catch (error) {
      return "does not answer: " + (error.cause?.message ?? error.message);
    }
  }

  async function stop() {
    front?.closeAllConnections();
    front?.close();
    await halt();
    await rm(directory, {recursive: true, force: true, maxRetries: 5});
  }

  try {
    await boot();
  } catch (error) {
    await stop();
    throw error;
  }

  const {received, sockets, connections, events, request, socket} = openLine(port);
  const read = async path => (await request("check", path)).json();
  const community = async () => (await read("/.well-known/communities")).communities.retro;
  return {
    host, token, received, sockets, connections, events, stop, request, socket, community, address: host + "/retro",
    state: async () => ({log, text: running ? `its process runs and its port ${port} ${await probe()}` : "its process has stopped"}),
    guild: async () => read("/api/v10/guilds/" + (await read("/v1/communities/" + await community())).guildSnapshot.id),
    // Newest first, with both the wire IDs and the operator's own.
    history: id => read(`/api/v10/channels/${id}/messages?limit=50`),
    // Operators load roles and permissions at startup. The store, token and address stay the same.
    async restart(permissionOverwrites, {roles, assignments} = {}) {
      await halt();
      env.INTERCORD_RETRO_ROLES_PATH = join(directory, "roles.json");
      await writeFile(env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify({permissionOverwrites, roles, assignments}));
      await boot();
    },
    // A second client of the same operator, with its own nonce for every post.
    async post(room, content) {
      const response = await request("second client", `/v1/channels/${room}/messages`, {
        method: "POST", headers: {authorization: "Bearer " + token, "content-type": "application/json"},
        body: JSON.stringify({content, nonce: randomBytes(12).toString("hex")})
      });
      if (!response.ok) throw new Error(`The second client's post was refused with ${response.status}`);
      return response.json();
    },
    // Real TLS, because only a server can see the cookies and headers that Chromium finally sends.
    async listen() {
      const key = join(directory, "key.txt"), certificate = join(directory, "certificate.txt");
      await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
        "-subj", "/CN=" + host, "-keyout", key, "-out", certificate], {stdio: "ignore"});
      front = createTlsServer({key: await readFile(key), cert: await readFile(certificate)}, async (incoming, outgoing) => {
        try {
          const streams = incoming.url.startsWith("/v1/public/live/");
          const abort = new AbortController();
          outgoing.once("close", () => abort.abort());
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          const {host: _host, connection: _connection, ...headers} = incoming.headers;
          const response = await request("browser", incoming.url, {
            method: incoming.method, headers, raw: headerPairs(incoming), body: chunks.length ? Buffer.concat(chunks) : undefined,
            signal: streams ? abort.signal : undefined
          });
          const reply = Object.fromEntries(["content-type", "access-control-allow-origin"]
            .map(name => [name, response.headers.get(name)]).filter(([, value]) => value));
          outgoing.writeHead(response.status, reply);
          if (streams && response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
          else outgoing.end(Buffer.from(await response.arrayBuffer()));
        } catch {
          if (!outgoing.headersSent) outgoing.writeHead(502).end();
          else outgoing.destroy();
        }
      }).listen(0, "127.0.0.1");
      await once(front, "listening");
      return front.address().port;
    }
  };
}
