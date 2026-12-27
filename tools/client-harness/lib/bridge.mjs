// Stands in for Vencord's desktop IPC. The plugin's own chat.ts and liveBridge.ts run in Node, as
// they do in the desktop app. native.ts is not covered: it needs Electron, public DNS and TLS.
import {registerHooks} from "node:module";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

export async function loadTransport(plugin) {
  const hooks = registerHooks({
    resolve: (specifier, context, next) => next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
  });
  try {
    const load = name => import(pathToFileURL(join(plugin, name)).href);
    const [chat, live] = [await load("chat.ts"), await load("liveBridge.ts")];
    return {createChat: chat.createChat, ForbiddenResponse: chat.ForbiddenResponse, liveBridge: live.liveBridge};
  } finally {
    hooks.deregister();
  }
}

// via names the client in the operator's records, for scenarios with more than one. extend adds or replaces
// methods, for parts that the operator here does not have.
export function createBridge({createChat, ForbiddenResponse, liveBridge}, operators, {via = "desktop", extend = () => ({})} = {}) {
  const byHost = new Map(operators.map(operator => [operator.host, operator]));
  const calls = [];
  const watches = new Map();
  const faults = {dropAcknowledgements: 0};
  function operatorFor(host) {
    const operator = byHost.get(host);
    if (!operator) throw new Error("Unknown operator " + host);
    return operator;
  }

  const chat = createChat(() => ({
    canSend: true,
    async request(host, path, limit, write) {
      const {token, request} = operatorFor(host);
      const response = await request(via, path, {
        method: write?.method,
        headers: {
          accept: "application/json",
          ...write && {authorization: "Bearer " + token}, ...write?.body && {"content-type": "application/json"}
        },
        body: write?.body && JSON.stringify(write.body)
      });
      if (write?.method === "DELETE" && response.status === 204) return undefined;
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new (response.status === 403 ? ForbiddenResponse : Error)(`Unexpected HTTP status ${response.status}`);
      }
      const text = await response.text();
      if (Buffer.byteLength(text) > limit) throw new Error("Oversized response");
      // The operator has stored the message. Only its answer is lost.
      if (write?.method === "POST" && faults.dropAcknowledgements > 0) {
        faults.dropAcknowledgements--;
        throw new Error("Community request timed out");
      }
      return JSON.parse(text);
    }
  }));

  const methods = {
    discover: address => chat.discover(address),
    community: address => chat.community(address),
    history: (address, origin, id, channel, _visit, cursor) => chat.history(address, origin, id, channel, cursor),
    send: (address, origin, id, channel, content, nonce, replyTo, replyDiscordId) =>
      chat.send(address, origin, id, channel, content, nonce, replyTo, replyDiscordId),
    edit: (address, origin, id, channel, message, content, discordId) =>
      chat.edit(address, origin, id, channel, message, content, discordId),
    remove: (address, origin, id, channel, message, discordId) => chat.remove(address, origin, id, channel, message, discordId),
    watch(key, address, origin, id, channel) {
      const {path} = chat.liveTarget(address, origin, id, channel);
      const operator = operatorFor(new URL(origin).hostname);
      const live = liveBridge((query, handlers) => {
        const socket = operator.socket(path + query, {via});
        socket.onmessage = event => handlers.message(event.data);
        socket.onclose = event => handlers.close(event.code);
        socket.onerror = () => handlers.close();
        return {send: text => socket.send(text), close: () => socket.close()};
      });
      watches.get(key)?.stop();
      watches.set(key, live);
      return live.wait();
    },
    nextUpdate: key => watches.get(key)?.wait() ?? "closed",
    unwatch(key) {
      watches.get(key)?.stop();
      watches.delete(key);
    }
  };

  Object.assign(methods, extend({...methods}));

  return {
    calls, faults, names: Object.keys(methods),
    async call(name, args) {
      calls.push({name, args});
      try {
        // JSON turns an omitted argument into null, which Electron would not.
        return {value: await methods[name](...args.map(arg => arg === null ? undefined : arg))};
      } catch (error) {
        return {error: error.message};
      }
    },
    stop() {
      for (const live of watches.values()) live.stop();
      watches.clear();
    }
  };
}
