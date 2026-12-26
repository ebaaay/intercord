# Client harness

Runs the plugin inside Discord's current web app, with an invented user and no Discord account. Use it for anything a person would see or click in Discord.

```sh
cd tools/client-harness
npm ci --ignore-scripts
npm run setup    # pinned Vencord and Chromium, and the gateway
npm run check    # every scenario and the patch check
npm test         # offline tests of the harness's own rules
```

You need Node.js 24, Elixir 1.18 with OTP 27, Git and OpenSSL. Downloads, builds and `results/` go to `intercord-client-harness` in your user cache directory, about 1 GB. Set `INTERCORD_HARNESS_CACHE` to move them, but not to a path under `node_modules`. Never commit anything from there: it holds Discord's files and screenshots of its interface.

## What runs

- Vencord's web build with the plugin from `apps/vencord/plugin`, in a new Chromium profile for each scenario. `--plugin DIR` tests another copy.
- The repository's real gateway, once per host, with its own store and guest token.
- The plugin's own `chat.ts` and `liveBridge.ts` in Node, in place of the desktop app's IPC. One scenario also covers Vencord Web, where the browser contacts the operator itself over TLS.

It does not cover `native.ts`, Electron, Vesktop, member sessions or a real account's data.

## Network rules

Chromium cannot resolve any public name. Node downloads the app page and files under `https://discord.com/assets/` for it, without cookies, headers or a token. REST and Gateway calls are answered locally, as are the few background requests listed in [network.mjs](lib/network.mjs). Any other request is blocked and fails the scenario. After each scenario the harness also searches the recorded traffic for Discord credentials at the operator and for operator data in Discord requests.

Do not add a real account, token or browser profile.

## Results

The run exits with 0 only if every name in [scenarios/index.mjs](scenarios/index.mjs) and the patch check ran and passed. `--only NAME,NAME` runs part of the list for development and always exits with 1. `--jobs N` sets how many run at once, 3 by default.

`patch-drift` loads all of Discord's modules. Each patch must match exactly one module, and each replacement must change it and still parse. A patch that matches several modules fails, because Vencord patches whichever loads first.

A clean run takes about a minute. On a machine that is already busy it can take several, and waits can run out: use `--jobs 1` there, or start the Client harness workflow by hand.

## Add a scenario

Create `scenarios/your-name.mjs` and add `your-name` to `scenarios/index.mjs`.

```js
export const title = "What a person can do";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.write("Hello");
  await client.row("Hello").waitFor();
}
```

Optional exports are `hosts` for more than one operator, `start` (`"channel"` or `"friends"`) and `holdModule`, which delays the Discord script containing a text. Wait for conditions and never for a fixed time. [client.mjs](lib/client.mjs) has the shared actions.

## When it fails without a change here

Discord ships new builds often. Start with `patch-drift`, then the logged errors and the screenshot in `results/`. An "Unexpected network use" line can be a new background request. Add it to the list only if it is harmless to answer with 404.
