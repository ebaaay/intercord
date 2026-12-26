// Node-only test adapter. Never bundle this fixture in a plugin.
// It runs the plugin's ordinary desktop build against local TLS servers. The
// plugin has no switch for this: Node's own resolver and TLS connector are
// replaced from outside, and the build constant is set as a real build sets it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { isIP } from "node:net";
import tls from "node:tls";

const directory = new URL("../plugin/", import.meta.url).href;
const module = source => "data:text/javascript," + encodeURIComponent(source);
const desktops = new Map();

// Electron exists only in the app. Each build below gets its own stand-in.
registerHooks({
    resolve(specifier, context, next) {
        const parent = context.parentURL;
        if (!parent?.startsWith(directory)) return next(specifier, context);
        const key = new URL(parent).searchParams.get("release");
        const at = name => next(directory + name + ".ts" + (key ? "?release=" + key : ""), context);
        if (!key) return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
        const { origin, lab } = desktops.get(key);
        if (specifier === "electron") {
            return next(module("import { electronFor } from " + JSON.stringify(import.meta.url) +
                "; export const { BrowserWindow, clipboard, dialog, shell } = electronFor(" + JSON.stringify(key) + ");"), context);
        }
        if (specifier === "./signInOrigin") return next(module("export const signInOrigin = " + JSON.stringify(origin) + ";"), context);
        if (specifier === "./lab" && lab) return next(module("export const lab = " + JSON.stringify(lab) + ";"), context);
        return /^\.\/\w+$/.test(specifier) ? at(specifier.slice(2)) : next(specifier, context);
    }
});

export function electronFor(key) {
    return desktops.get(key).electron;
}

// The plugin as an ordinary build with `origin` as its sign-in service. `pair`
// stands in for the person: it gets what the dialog, clipboard and browser got.
// `hold` leaves the dialog open until its signal closes it, as Electron does, or
// answers late with another button. `windows` maps an IPC sender to its window.
// `lab` makes it the older guest-lab build instead.
export async function releaseDesktop(origin, pair = () => {}, lab) {
    const key = randomUUID();
    const seen = { dialogs: [], parents: [], copied: [], opened: [] };
    const windows = new Map();
    let press = 0, held, clipboard = "";
    desktops.set(key, { origin, lab, electron: {
        BrowserWindow: { fromWebContents: sender => windows.get(sender) ?? null },
        dialog: { async showMessageBox(...args) {
            const options = args.pop();
            seen.dialogs.push(options);
            seen.parents.push(args[0]);
            if (held) await once(options.signal, "abort");
            return { response: held ? held.answer ?? options.cancelId : typeof press === "function" ? await press(options) : press };
        } },
        clipboard: {
            readText: () => clipboard,
            writeText(text) { seen.copied.push(clipboard = text); },
            clear() { clipboard = ""; }
        },
        shell: { async openExternal(url) {
            seen.opened.push(url);
            await pair(seen.copied.at(-1), url);
        } }
    } });
    const native = await import(directory + "native.ts?release=" + key);
    return {
        native, seen, windows, press(button) { press = button; }, hold(answer) { held = { answer }; },
        copy(text) { clipboard = text; }, pasted: () => clipboard
    };
}

const { connect } = tls, { lookup: resolve } = dns;
const zones = [];
const zone = name => zones.findLast(({ hosts }) => Object.hasOwn(hosts, name));

// `hosts` maps a DNS name to { port, ca, addresses }. `addresses` is a list of
// answers, used in order, and the last one repeats. The plugin's own checks run
// unchanged. Only a public address it accepted is then sent to the local port.
// A private address it accepted would be dialled as it is. One test can add
// several networks if their names differ.
export function publicNetwork(mock, hosts) {
    const network = { hosts, lookups: [], connections: [], asked: new Map() };
    zones.push(network);
    mock.method(dns, "lookup", (name, options, done) => {
        // Listening on an address also asks here.
        if (isIP(name)) return resolve(name, options, done);
        const { hosts, lookups, asked } = zone(name) ?? network;
        lookups.push(name);
        const answers = hosts[name]?.addresses ?? (hosts[name] ? [["1.1.1.1"]] : []);
        const turn = asked.get(name) ?? 0;
        asked.set(name, turn + 1);
        const answer = answers[Math.min(turn, answers.length - 1)];
        setImmediate(() => answer
            ? done(null, answer.map(address => ({ address, family: isIP(address) })))
            : done(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []));
    });
    mock.method(tls, "connect", options => {
        // A test's own clients name loopback and their CA themselves.
        if (options.host === "127.0.0.1") return connect(options);
        const { host, lookup } = options, { hosts, connections } = zone(host) ?? network;
        const target = hosts[host];
        assert.equal(options.port, 443);
        assert.equal(options.servername, host);
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.agent, false);
        assert.equal(typeof lookup, "function");
        for (const name of ["ca", "cert", "key", "pfx", "checkServerIdentity", "secureContext", "socket"]) {
            assert.equal(options[name], undefined, name);
        }
        return connect({
            ...options, port: target?.port, ca: target?.ca,
            lookup(name, wanted, done) {
                lookup(name, { ...wanted, all: true }, (error, addresses) => {
                    if (error) return done(error, []);
                    connections.push([name, ...addresses.map(entry => entry.address)]);
                    const local = addresses.map(({ address }) =>
                        ({ address: /^(?:127|10|192\.168)\./.test(address) ? address : "127.0.0.1", family: 4 }));
                    if (wanted.all) done(null, local);
                    else done(null, local[0].address, 4);
                });
            }
        });
    });
    return network;
}
