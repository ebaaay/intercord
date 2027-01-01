// Plays the rest of the world for an app inside the fence: Discord by the rules of network.mjs and
// discord.mjs, and each operator by passing requests on to its gateway. Every request that gets an
// answer is recorded as it came, with all header lines and its body, and of a WebSocket every message, ping, pong and
// close reason. What it refuses, or cannot read as HTTP or WebSocket, is a violation.
// Only files under https://discord.com/assets/ are really fetched, and the app chooses which. So a file name
// is the one thing it can send to the internet.
import {once} from "node:events";
import {createServer} from "node:https";
import {createSecureContext} from "node:tls";
import {buffer} from "node:stream/consumers";
import {WebSocketServer} from "ws";
import {account, answerApi, isGateway, serveGateway} from "./discord.mjs";
import {headerPairs} from "./operator.mjs";
import {appDocument, buildNumber, classify, isDiscord} from "./network.mjs";

// Vesktop looks for its own updates on every start, and Electron for a spelling dictionary. Our certificate
// does not name these hosts, so the connection ends in the TLS greeting, before any request.
const refused = new Set(["github.com", "redirector.gvt1.com"]);
const known = name => isDiscord("https://" + name) || name === "badges.vencord.dev";

export function expected(name, operators) {
  return refused.has(name) || known(name) || operators.some(({host}) => host === name);
}

// Before Discord's own code, as if this account had signed in earlier. The cookie is bait for the leak checks.
export function signedIn(html) {
  const script = `<script>localStorage.setItem("token", ${JSON.stringify(JSON.stringify(account.token))})</script>`;
  const text = html.toString();
  const parts = text.split("<head>");
  if (parts.length !== 2) throw new Error("Discord's page has another structure");
  return parts.join("<head>" + script);
}

const connectionHeaders = new Set(["connection", "content-encoding", "content-length", "host", "keep-alive", "transfer-encoding", "accept-encoding"]);
const forwarded = headers => Object.fromEntries([...headers].filter(([name]) => !connectionHeaders.has(name)));

// Discord's page reads from its other hosts, so they must allow it.
function crossOrigin(headers) {
  return headers.origin === "https://discord.com" ? {
    "access-control-allow-origin": headers.origin, "access-control-allow-credentials": "true",
    "access-control-allow-methods": headers["access-control-request-method"] ?? "GET", "access-control-allow-headers": headers["access-control-request-headers"] ?? "*"
  } : {};
}

// What a client sends besides messages, and what ws refuses to read.
function record(client, frames, violation) {
  const add = data => { if (data.length) frames.push(data.toString()); };
  client.on("ping", add);
  client.on("pong", add);
  client.on("close", (_code, reason) => add(reason));
  client.on("error", error => violation("Unreadable WebSocket frame: " + error.message));
}

export async function openFront({path, tls, assets, operators, faults, via, session, violation, activity, holdModule, released}) {
  const operatorOf = host => operators.find(operator => operator.host === host);
  const context = createSecureContext(tls);
  const sockets = new WebSocketServer({noServer: true, perMessageDeflate: false});
  const pending = new Map();

  async function toOperator(operator, incoming, outgoing) {
    const body = await buffer(incoming);
    if (faults.offline) {
      // The operator never hears of it, but the leak checks must.
      operator.received.push({at: Date.now(), via, method: incoming.method, path: incoming.url, headers: incoming.headers,
        raw: headerPairs(incoming), body: body.length ? body.toString() : undefined, status: "offline"});
      return incoming.socket.destroy();
    }
    if (incoming.method === "DELETE" && /\/pins\/msg-\d+$/.test(incoming.url)) await faults.pinRemoval;
    const response = await operator.request(via, incoming.url, {
      method: incoming.method, headers: forwarded(Object.entries(incoming.headers)), raw: headerPairs(incoming), body: body.length ? body : undefined
    });
    const answer = Buffer.from(await response.arrayBuffer());
    if (faults.offline) return incoming.socket.destroy();
    if (incoming.method === "POST" && incoming.url.endsWith("/attachments")) await faults.attachmentReceipt;
    // The operator has stored the message, poll, emoji, sticker, vote, reaction or answer. Only its answer is lost. A read mark can come in between.
    if ((incoming.method === "POST" && /\/(?:messages|polls|emojis|stickers|threads)(?:\?autoArchive=true)?$/.test(incoming.url) || /\/(?:@me|vote)$/.test(incoming.url) || incoming.method === "PUT" && /\/(?:threads\/[^/]+\/members\/[^/]+|onboarding-responses)$/.test(incoming.url)) && faults.dropAcknowledgements > 0) {
      faults.dropAcknowledgements--;
      return incoming.socket.destroy();
    }
    outgoing.writeHead(response.status, forwarded(response.headers)).end(answer);
  }

  async function toDiscord(address, incoming, outgoing) {
    const body = (await buffer(incoming)).toString();
    const raw = headerPairs(incoming);
    // Chromium asks first before some requests to another of Discord's hosts.
    const asked = incoming.method === "OPTIONS" && incoming.headers["access-control-request-method"];
    const kind = classify(asked || incoming.method, address, incoming.headers["sec-fetch-dest"] === "document" ? "document" : "other", session.member);
    const reply = ({status, contentType, body}, headers) =>
      outgoing.writeHead(status, {...contentType && {"content-type": contentType}, ...crossOrigin(incoming.headers), ...headers}).end(body);
    if (kind === "local") {
      session.answered.push({method: incoming.method, url: address, headers: incoming.headers, raw, body});
      if (asked) return reply({status: 204});
      return reply(answerApi(incoming.method, new URL(address).pathname));
    }
    if (kind !== "document" && kind !== "asset") {
      if (session.member) session.answered.push({method: incoming.method, url: address, raw, body});
      violation(`${incoming.method} ${address.slice(0, 200)}`);
      return reply({status: 404});
    }
    session.answered.push({method: incoming.method, url: address, headers: {}, raw, body});
    session.loading.add(address);
    const file = await assets.get(kind === "document" ? appDocument : address).finally(() => session.loading.delete(address));
    if (kind === "document") {
      assets.discordBuild ??= buildNumber(file.body);
      return reply({...file, body: signedIn(file.body)}, {"set-cookie": `harness=${account.cookie}; Path=/; Secure; SameSite=None`});
    }
    if (holdModule && file.body.includes(holdModule)) {
      session.held.push(address);
      await released;
    }
    return reply(file);
  }

  const server = createServer({
    ...tls,
    SNICallback(name, done) {
      if (!expected(name, operators)) {
        if (session.member) session.answered.push({servername: name});
        violation("Connection to " + name);
      }
      done(null, context);
    }
  }, async (incoming, outgoing) => {
    activity();
    const {host} = incoming.headers;
    const operator = operatorOf(host);
    try {
      await (operator ? toOperator(operator, incoming, outgoing) : toDiscord(`https://${host}${incoming.url}`, incoming, outgoing));
    } catch (error) {
      violation(`${host}: ${error.message}`);
      incoming.socket.destroy();
    }
  });

  // Other codes are connections that ended early.
  server.on("clientError", (error, socket) => {
    if (error.code?.startsWith("HPE_")) violation("Unreadable request: " + error.message);
    socket.destroy();
  });
  server.on("connect", (incoming, socket) => {
    violation("CONNECT " + incoming.url.slice(0, 200));
    socket.destroy();
  });

  server.on("upgrade", (incoming, socket, head) => {
    activity();
    const {host} = incoming.headers;
    const operator = operatorOf(host);
    const accept = use => sockets.handleUpgrade(incoming, socket, head, use);
    if (operator?.socket) {
      const messages = [];
      const upstream = operator.socket(incoming.url, {via, raw: headerPairs(incoming), messages});
      // Record the attempt and its headers even when the client will get no answer to the upgrade.
      const hold = faults.holdLiveUpgrade;
      // Whatever ends the client's side, also before it got through, ends the operator's.
      pending.set(socket, upstream);
      socket.on("error", () => {});
      socket.on("close", () => {
        pending.delete(socket);
        upstream.close();
      });
      upstream.onerror = () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      if (faults.offline) return socket.destroy();
      upstream.onopen = () => {
        if (hold) return;
        accept(client => {
          pending.delete(socket);
          record(client, messages, violation);
          upstream.onmessage = ({data}) => client.send(data);
          upstream.onerror = () => client.terminate();
          upstream.onclose = ({code, reason}) => {
            if (code === 1005) client.close();
            else if (code === 1006 || code === 1015) client.terminate();
            else client.close(code, reason);
          };
          client.on("message", data => upstream.send(data.toString()));
        });
      };
      return;
    }
    const address = `wss://${host}${incoming.url}`;
    if (!isGateway(address)) {
      if (session.member) session.answered.push({method: "WebSocket", url: address, raw: headerPairs(incoming)});
      violation("WebSocket " + address.slice(0, 200));
      return socket.destroy();
    }
    session.answered.push({method: "WebSocket", url: address, headers: {}, raw: headerPairs(incoming), body: ""});
    accept(client => {
      record(client, session.frames, violation);
      serveGateway({
        url: () => address, send: data => client.send(data), close: () => client.close(), onMessage: use => client.on("message", (data, binary) => use(binary ? data : data.toString()))
      }, session.frames, violation, activity);
    });
  });

  server.listen(path);
  await once(server, "listening");
  return {
    port: server.address().port,
    async close() {
      for (const [socket, upstream] of pending) {
        socket.destroy();
        upstream.close();
      }
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
