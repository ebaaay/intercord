// Runs the repository's real gateway as a disposable operator with its own store and guest token.
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer as createTlsServer} from "node:https";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {repository} from "./config.mjs";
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

  async function boot() {
    const child = start("elixir", [script], {cwd: repository, env, stdio: ["pipe", "pipe", "pipe"]});
    const stopped = new Promise(resolve => child.once("close", resolve));
    let log = "";
    child.stderr.on("data", chunk => { log = (log + chunk).slice(-4000); });
    halt = async () => {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped;
      clearTimeout(timeout);
    };
    const lines = createInterface({input: child.stdout});
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The gateway did not start in 120 seconds\n" + log)), 120_000);
      child.once("error", reject);
      child.once("close", () => reject(new Error("The gateway stopped early. Run npm run setup.\n" + log)));
      lines.on("line", line => {
        log = (log + line + "\n").slice(-4000);
        if (!line.includes("harness-ready")) return;
        clearTimeout(timeout);
        resolve();
      });
    });
    const health = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(15_000)});
    if (!health.ok) throw new Error(`The gateway answered ${health.status} to a health check`);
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

  const received = [];
  async function request(via, path, {method = "GET", headers = {}, body} = {}) {
    // Record before sending, including requests the gateway rejects.
    received.push({at: Date.now(), via, method, path, headers, body: body?.toString()});
    return fetch(`http://127.0.0.1:${port}${path}`, {method, headers, body, redirect: "error", signal: AbortSignal.timeout(15_000)});
  }

  const sockets = [];
  const events = [];
  const read = async path => (await request("check", path)).json();
  const community = async () => (await read("/.well-known/communities")).communities.retro;
  return {
    host, token, received, sockets, events, stop, request, community, address: host + "/retro",
    guild: async () => read("/api/v10/guilds/" + (await read("/v1/communities/" + await community())).guildSnapshot.id),
    socket(path) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      sockets.push(socket);
      socket.addEventListener("message", ({data}) => events.push({at: Date.now(), ...JSON.parse(data)}));
      return socket;
    },
    // Newest first, with both the wire IDs and the operator's own.
    history: id => read(`/api/v10/channels/${id}/messages?limit=50`),
    // Operators load permissions at startup. The store, token and address stay the same.
    async restart(permissionOverwrites) {
      await halt();
      env.INTERCORD_RETRO_ROLES_PATH = join(directory, "roles.json");
      await writeFile(env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify({permissionOverwrites}));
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
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          const {host: _host, connection: _connection, ...headers} = incoming.headers;
          const response = await request("browser", incoming.url, {
            method: incoming.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined
          });
          const reply = Object.fromEntries(["content-type", "access-control-allow-origin"]
            .map(name => [name, response.headers.get(name)]).filter(([, value]) => value));
          outgoing.writeHead(response.status, reply).end(Buffer.from(await response.arrayBuffer()));
        } catch {
          outgoing.writeHead(502).end();
        }
      }).listen(0, "127.0.0.1");
      await once(front, "listening");
      return front.address().port;
    }
  };
}
