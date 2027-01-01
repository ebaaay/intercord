# Supporting another plugin host

Vencord is the first plugin host supported by Intercord. A plugin host loads the integration into the Discord client. A server operator runs the chat service. Choosing a different plugin host should leave the server address, community identity and permissions unchanged.

## What a second integration can reuse

The [chat client](../apps/vencord/plugin/chat.ts) accepts a connection factory. It owns discovery, channel and history parsing, identity checks and message actions. Its [discovery code](../apps/vencord/plugin/discover.ts) takes a request function so it can work independently of the UI. The source currently lives with the plugin because the [Vencord build](../apps/vencord/README.md) copies that folder as a unit. The [plugin license](../apps/vencord/plugin/LICENSE) applies to reused code.

For a read-only prototype, start with [createWebClient](../apps/vencord/plugin/webClient.ts). It takes a trusted HTTPS hostname set by the integration. It uses standard web APIs, omits cookies, limits response sizes and rejects redirects, cross-host discovery and writes. A program outside a plugin host can use the [client library](../packages/client/README.md) instead, which is under the AGPL. Use the [web tests](../apps/vencord/test/web.test.mjs) to try this with synthetic data.

```ts
// Example for a bundler that resolves TypeScript modules.
import { createWebClient } from "./webClient";

const client = createWebClient("games.example");
const server = await client.community("games.example/retro");
```

The example address is a placeholder. A real browser deployment needs a trusted certificate and permission from the operator for cross-origin reads. Keep the address configured by the builder separate from the server address a user types.

## What each host needs to supply

- **Lifecycle and UI.** Load the plugin, register its views and settings, and remove event listeners, timers and UI on unload. Vencord's component bindings and patches are specific to its host.
- **Storage.** Keep settings scoped to the active account and server. Removing a sidebar entry must leave membership untouched. Never use a saved address as proof of membership.
- **Networking.** Make each capability explicit. Start with read-only requests and keep native functions behind the host adapter. Leave live delivery disabled unless the host can isolate its connection from Discord credentials.
- **Packaging.** Follow the target host's build and distribution requirements. Keep framework imports out of the shared discovery and chat modules.

## Candidates and acceptance criteria

[BetterDiscord](https://docs.betterdiscord.app/plugins/introduction/structure) would exercise a different plugin lifecycle. It expects a single `.plugin.js` file with `start()` and `stop()`. [Equicord](https://github.com/Equicord/Equicord) is another candidate for a compatibility build. Neither has been verified with Intercord. Vesktop running the Vencord plugin still counts as the Vencord integration.

Before advertising support, record the host version and demonstrate the same Retro Games fixture in both integrations. Add the server, look up its operator, open a channel, read history, switch back to Discord, disable the plugin and re-enable it without duplicate entries. Check a denied read and a second server with overlapping IDs. Verify that no Discord credentials reach either operator. Document which features work, including whether a user can actually join, write or receive live updates.
