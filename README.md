![Intercord - Bring your own server. Browse self-hosted servers alongside your Discord servers.](docs/images/intercord.png)

<p align="center">
  <a href="https://github.com/ebaaay/intercord/actions/workflows/ci.yml"><img src="https://github.com/ebaaay/intercord/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="docs/compatibility-roadmap.md"><img src="https://img.shields.io/badge/status-prototype-FF5029" alt="Status: prototype"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/core-AGPL--3.0--only-365673" alt="Core license: AGPL-3.0-only"></a>
  <a href="apps/vencord/plugin/LICENSE"><img src="https://img.shields.io/badge/plugin-GPL--3.0--or--later-365673" alt="Plugin license: GPL-3.0-or-later"></a>
</p>

Intercord adds self-hosted, Discord-like community servers to your Discord sidebar, next to your Discord servers. Each community runs on its operator's host, which keeps its channels, members and messages. [Vencord](apps/vencord/README.md) is the first supported plugin host, and we plan to support others.

Intercord is a prototype. Member sign-in has run with real Discord accounts only once, in a supervised test with two accounts, and ordinary builds do not include it yet.

## What works today

The [Phoenix gateway](services/elixir/gateway) runs in one of two modes.

### Public sample

By default it serves one sample community with made-up members and messages. You can browse it without an account or a database. The code calls the sample **Retro Games** and gives it the address `retro`.

| Client | Available with the sample |
| --- | --- |
| Desktop | Read channels and follow live updates. The plugin polls for changes if the live connection drops. |
| [Private desktop lab](deploy/README.md#optional-shared-guest-for-desktop-testing) | Post, reply, edit and delete as **Lab guest**. Everyone with the token can edit or delete any guest post. |
| [Vencord Web](apps/vencord/README.md#desktop-and-web-access) | Read from one trusted HTTPS host configured at build time. The default build has no host configured. |

### Member communities

An operator can instead run the gateway for one community with individual members, stored in MongoDB by a [Rust storage worker](services/storage-mongo/README.md). Automated tests cover the following with Discord simulated. The supervised test tried sign-in, chat, a timeout and a ban with real accounts.

- [Sign in with Discord](apps/vencord/README.md#member-sign-in) through a separate sign-in service, then join directly or with an invite. Members can create and manage invites if their permissions allow it.
- Text, announcement and forum channels with roles and permissions. Members can post, reply, edit and delete, see live updates in text and announcement channels and attach files.
- Members whose role allows it can change the community's settings, channels and channel permissions, and can time out, kick and ban others. The owner can also transfer ownership.

This is not ready for general use. The project has not chosen the sign-in service's address, so ordinary desktop builds cannot sign in. The [hosting guide](docs/self-hosting.md) goes from an empty Debian machine to the first message, but you need a desktop build with your sign-in service's [address set](apps/vencord/README.md#member-sign-in). Member sign-in is desktop only.

Voice calls work in the desktop app if the operator of a community has [set them up](docs/voice-turn.md#switch-voice-on). The host can hear them. No public community offers them yet. The [thumbnail maker](services/media) is installed with a [community host](deploy/host/README.md), for the picture of the community, custom emoji, role icons and thumbnails of attachments. No client shows these thumbnails yet. The [link preview fetcher](services/unfurl) is installed with it too, and stays off until the operator turns it on. See the [roadmap](docs/compatibility-roadmap.md) for the remaining work.

## Try the sample community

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

1. Follow the [Debian lab guide](deploy/README.md) to configure TLS and build the plugin for your lab host. The build needs the plugin's [WebSocket dependency](apps/vencord/README.md) in the Vencord checkout.
2. Enable **Intercord** in Vencord settings. Choose **Add a server**, enter a name and `intercord.test/retro`, then choose **Look up server**.
3. Confirm **Retro Games** and **https://intercord.test**, choose **Add to sidebar** and open the new server icon. Look for recent messages in **#general**. Press Escape to return to Discord.

## How it works

```mermaid
flowchart TB
    client["Intercord plugin in Vencord"] -->|"HTTPS lookup"| domain["Community domain"]
    domain -->|"Operator origin and community ID"| client
    client <-->|"HTTPS, WSS live updates on desktop"| gateway["Phoenix gateway"]
    gateway -->|"Sample mode"| sample["Sample community<br/>and optional guest posts"]
    gateway -.->|"Member mode, private pipe"| worker["Rust storage worker"]
    worker -.-> store[("MongoDB")]
    client -.->|"Member sign-in"| identity["Sign-in service"]
    identity -.->|"OAuth"| discord["Discord"]
```

Dashed lines apply only to member communities. The sign-in service returns a signed proof to the plugin, which passes it to the gateway. The gateway verifies it without contacting the service. The community never receives a Discord password or token.

The [client integration guide](docs/client-integrations.md) explains which parts another plugin host can reuse.

The [plugin](apps/vencord/plugin/discover.ts) reads [the discovery document](packages/protocol/examples/discovery.json) at `/.well-known/communities` and checks the community ID against the operator's metadata. In the lab, the gateway serves both discovery and chat. On desktop, the two hosts can differ. A matching ID alone does not establish trust.

## Development

Run each suite independently from the repository root. None requires a live Discord account, OAuth credentials or a database.

| Component | Toolchain | Commands |
| --- | --- | --- |
| [Vencord client](apps/vencord) and [protocol](packages/protocol) | Node.js 22.18 or later in 22.x, or 24+ | `npm ci`, then `npm test` |
| [Sign-in service](services/identity) | Node.js 24+ | `npm ci --prefix services/identity`, then `npm test --prefix services/identity` |
| [Gateway](services/elixir/gateway) | Elixir 1.17+ and Node.js | `mix deps.get --check-locked`, then `mix test` |
| [Admission and ownership rules](services/storage) | Stable Rust and Node.js 24+ | `cargo test --workspace` and `node --test services/storage/test/recovery.test.mjs` |
| [Storage worker](services/storage-mongo) | Stable Rust | `cargo test --locked --manifest-path services/storage-mongo/Cargo.toml` |

The storage worker's [MongoDB tests](.github/workflows/mongo-integration.yml) run separately on Linux. The audio server, thumbnail maker and link preview fetcher have their own instructions in their folders.

For client changes, also run `npm run typecheck`, `npm run lint` and `npm run format:check`. The [tools](tools) directory includes the offline sidebar check and lab build scripts.

Read the [server design](docs/server-design.md) for discovery and channel semantics and the [backend notes](docs/discord-backend.md) for authentication proposals and acceptance tests.

## Contributing

Start with [the contribution guide](CONTRIBUTING.md). Wait for a maintainer to mark an issue **ready for PR** before submitting code. Include evidence that you tested the change and disclose any AI assistance.

Read the [AI assistance policy](AI_POLICY.md) for disclosure examples and the [maintainer guide](docs/maintaining.md) for review criteria. Follow the [code of conduct](CODE_OF_CONDUCT.md) and [report security issues privately](SECURITY.md).

## Licensing

Intercord is licensed under the [GNU AGPL version 3 only](LICENSE) (`AGPL-3.0-only`), except for [apps/vencord](apps/vencord), which uses the [GNU GPL version 3 or later](apps/vencord/plugin/LICENSE) (`GPL-3.0-or-later`). [One shared file](docs/licensing.md) is available under both. Third-party material retains its own terms.

Self-hosting and paid managed hosting are both permitted. See [licensing and hosting](docs/licensing.md) for source obligations and [contribution terms](CONTRIBUTING.md#contribution-terms) before submitting a patch.

Intercord is an independent project with no affiliation with Discord or Vencord.
