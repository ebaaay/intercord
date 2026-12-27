![Intercord - Bring your own server. Browse self-hosted servers alongside your Discord servers.](docs/images/intercord.png)

<p align="center">
  <a href="https://github.com/ebaaay/intercord/actions/workflows/ci.yml"><img src="https://github.com/ebaaay/intercord/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="docs/compatibility-roadmap.md"><img src="https://img.shields.io/badge/status-prototype-FF5029" alt="Status: prototype"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/core-AGPL--3.0--only-365673" alt="Core license: AGPL-3.0-only"></a>
  <a href="apps/vencord/plugin/LICENSE"><img src="https://img.shields.io/badge/plugin-GPL--3.0--or--later-365673" alt="Plugin license: GPL-3.0-or-later"></a>
</p>

Intercord lets you add a self-hosted server to your Discord sidebar, browse its channels and read recent messages. [Vencord](apps/vencord/README.md) is the first supported plugin host. We’re working on server membership and plan to support other plugin hosts.

![Retro Games in Vencord, with the channel list, a conversation in #general and members grouped by role](docs/images/retro-games.png)

## What works today

The [Phoenix gateway](services/elixir/gateway) serves one sample community, **Retro Games**. You can browse it without joining as a member.

| Client | Available today |
| --- | --- |
| Desktop | Read channels and follow live updates. The plugin polls for changes if the live connection drops. |
| [Private desktop lab](deploy/README.md#optional-shared-guest-for-desktop-testing) | Post, reply, edit and delete as **Lab guest**. Everyone with the token can edit or delete any guest post. |
| [Vencord Web](apps/vencord/README.md#desktop-and-web-access) | Read from one trusted HTTPS host configured at build time. The default build has no host configured. |

**Individual membership is in development.** [Discord sign-in](services/identity/README.md) and [host membership](docs/host-membership-increment.md) run in separate offline tests. Adding a server to your sidebar saves its address. Joining as a member will be a separate step. See the [roadmap](docs/compatibility-roadmap.md) for the remaining work on joining, everyday chat, media and persistent storage.

## Try Retro Games

### Run the gateway locally

Use Elixir 1.17 or newer with Hex and Rebar installed. CI uses Elixir 1.18 and Erlang/OTP 27. From the repository root, start the sample without a Discord account or a database.

```sh
mix deps.get --check-locked
mix run --no-halt
```

In another terminal, check the server and look up the default community.

```sh
curl -fsS http://127.0.0.1:4000/health
curl -fsS http://127.0.0.1:4000/.well-known/communities
```

Expect `{"status":"ok"}` and a discovery document with `"default":"retro"`. The gateway listens on local HTTP and advertises `https://intercord.test` by default. The plugin requires HTTPS.

### Open the sample in Vesktop

1. Follow the [Debian lab guide](deploy/README.md) to configure TLS and build the plugin for your lab host.
2. Enable **Intercord** in Vencord settings. Choose **Add a server**, enter a name and `intercord.test/retro`, then choose **Look up server**.
3. Confirm **Retro Games** and **https://intercord.test**, choose **Add to sidebar** and open the new server icon. Look for recent messages in **#general**. Press Escape to return to Discord.

## How it works

```mermaid
flowchart LR
    client["Intercord in Vencord"] -->|"HTTPS lookup"| domain["Community domain"]
    domain -->|"Operator origin and community ID"| client
    client -->|"HTTPS for channels and messages"| gateway["Phoenix gateway"]
    gateway -->|"Live updates over WSS on desktop"| client
    gateway --> sample["Retro Games sample data"]
    gateway -->|"Optional guest posts"| store[("Private lab DETS file")]
```

The [client integration guide](docs/client-integrations.md) explains which parts another plugin host can reuse.

The [plugin](apps/vencord/plugin/discover.ts) reads [the discovery document](packages/protocol/examples/discovery.json) at `/.well-known/communities` and checks the community ID against the operator's metadata. In the lab, the gateway serves both discovery and chat. On desktop, the two hosts can differ. A matching ID alone does not establish trust.

## Development

Run each suite independently from the repository root. None requires a live Discord account, OAuth credentials or a database.

| Component | Toolchain | Commands |
| --- | --- | --- |
| [Vencord client](apps/vencord) and [protocol](packages/protocol) | Node.js 22.18 or later in 22.x, or 24+ | `npm ci`, then `npm test` |
| [Sign-in simulations](services/identity) | Node.js 24+ | `npm ci --prefix services/identity`, then `npm test --prefix services/identity` |
| [Gateway](services/elixir/gateway) | Elixir 1.17+ | `mix deps.get --check-locked`, then `mix test` |
| [Storage configuration](services/storage) | Stable Rust and Node.js 24+ | `cargo test --workspace` and `node --test services/storage/test/recovery.test.mjs` |

For client changes, also run `npm run typecheck`, `npm run lint` and `npm run format:check`. The [tools](tools) directory includes the offline sidebar check and lab build scripts.

Read the [server design](docs/server-design.md) for discovery and channel semantics and the [backend notes](docs/discord-backend.md) for authentication proposals and acceptance tests.

## Contributing

Start with [the contribution guide](CONTRIBUTING.md). Wait for a maintainer to mark an issue **ready for PR** before submitting code. Include evidence that you tested the change and disclose any AI assistance.

Read the [AI assistance policy](AI_POLICY.md) for disclosure examples and the [maintainer guide](docs/maintaining.md) for review criteria. Follow the [code of conduct](CODE_OF_CONDUCT.md) and [report security issues privately](SECURITY.md).

## Licensing

Intercord is licensed under the [GNU AGPL version 3 only](LICENSE) (`AGPL-3.0-only`), except for [apps/vencord](apps/vencord), which uses the [GNU GPL version 3 or later](apps/vencord/plugin/LICENSE) (`GPL-3.0-or-later`). [One shared file](docs/licensing.md) is available under both. Third-party material retains its own terms.

Self-hosting and paid managed hosting are both permitted. See [licensing and hosting](docs/licensing.md) for source obligations and [contribution terms](CONTRIBUTING.md#contribution-terms) before submitting a patch.

Intercord is an independent project with no affiliation with Discord or Vencord.
