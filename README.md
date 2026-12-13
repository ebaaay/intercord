# Intercord

Intercord opens self-hosted communities alongside Discord servers in Vencord. Pin a domain, open its channels and browse recent messages and members. The [plugin](apps/vencord/README.md) reuses Discord's interface and talks to the community operator over HTTPS.

**Status** — The Phoenix gateway serves one sample community, Retro Games. Desktop access is read-only by default. A [private lab build](deploy/README.md) can post, reply, edit and delete as a shared **Lab guest**. Vencord Web can read from one trusted host configured at build time. Individual accounts, Discord OAuth, membership, forums and production database drivers are planned.

See the [Discord compatibility roadmap](docs/compatibility-roadmap.md) for the phased migration and verification criteria.

## Workspaces

| Path | Purpose |
| --- | --- |
| [apps/vencord](apps/vencord) | TypeScript client logic |
| [packages/protocol](packages/protocol) | Shared discovery type and [example](packages/protocol/examples/discovery.json) |
| [services/elixir/gateway](services/elixir/gateway) | Elixir gateway in a Mix umbrella |
| [services/storage](services/storage) | Rust storage workspace member for MongoDB and ScyllaDB |
| [tools](tools) | Offline sidebar compatibility check and lab build staging |

## Development

Run each suite from the repository root with Node.js 22.18 or newer, Elixir 1.17 or newer and stable Rust. Each workspace can be tested independently.

```sh
npm ci
npm test
mix deps.get --check-locked
mix test
cargo test --workspace
```

The TypeScript tests use Node's built-in type stripping. No Discord account, OAuth credentials or running database is required. Start the gateway with `mix run --no-halt` and check `http://127.0.0.1:4000/.well-known/communities`. See the [Debian lab setup](deploy/README.md) for a Vesktop walkthrough over TLS.

## Contributing

Start with [the contribution guide](CONTRIBUTING.md). Wait for a maintainer to mark an issue **ready for PR** before submitting code. Include evidence that you tested the change and disclose any AI assistance.

Read the [AI assistance policy](AI_POLICY.md) for disclosure examples and the [maintainer guide](docs/maintaining.md) for review criteria. Follow the [code of conduct](CODE_OF_CONDUCT.md) and [report security issues privately](SECURITY.md).

## Licensing

Intercord is licensed under the [GNU AGPL version 3 only](LICENSE) (`AGPL-3.0-only`), except for [apps/vencord](apps/vencord), which uses the [GNU GPL version 3 or later](apps/vencord/plugin/LICENSE) (`GPL-3.0-or-later`). Third-party material retains its own terms.

Self-hosting and paid managed hosting are both permitted. See [licensing and hosting](docs/licensing.md) for source obligations and [contribution terms](CONTRIBUTING.md#contribution-terms) before submitting a patch.

## Design notes

- [Server discovery, hosting and channel semantics](docs/server-design.md)
- [Backend research, authentication and security acceptance tests](docs/discord-backend.md)

Intercord is an independent project with no affiliation with Discord or Vencord.
