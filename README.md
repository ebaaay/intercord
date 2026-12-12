# Intercord

Self-hosted communities accessible from Vencord. The design lets members join by domain, sign in with Discord OAuth and use chat and forums hosted by the community operator.

**Status** — The [Vencord sidebar preview](apps/vencord/README.md) pins bookmarks among Discord servers and looks up public community details on request. The Phoenix gateway serves discovery, metadata for one sample community and a health check. Authentication, membership, chat and database drivers are still planned.

## Workspaces

| Path | Purpose |
| --- | --- |
| [apps/vencord](apps/vencord) | TypeScript client logic |
| [packages/protocol](packages/protocol) | Shared discovery type and [example](packages/protocol/examples/discovery.json) |
| [services/elixir/gateway](services/elixir/gateway) | Elixir gateway in a Mix umbrella |
| [services/storage](services/storage) | Rust storage workspace member for MongoDB and ScyllaDB |
| [tools](tools) | Offline sidebar compatibility check for a supplied JavaScript bundle |

## Development

Run each suite from the repository root with Node.js 22.18 or newer, Elixir 1.17 or newer and stable Rust. Each workspace can be tested independently.

```sh
npm ci
npm test
mix deps.get --check-locked
mix test
cargo test --workspace
```

The TypeScript tests use Node's built-in type stripping. No Discord account, OAuth credentials or running database is required. Start the gateway with `mix run --no-halt` and check `http://127.0.0.1:4000/.well-known/communities`. See the [Debian lab setup](deploy/README.md) for a complete Vesktop lookup over TLS.

## Design notes

- [Server discovery, hosting and channel semantics](docs/server-design.md)
- [Backend research, authentication and security acceptance tests](docs/discord-backend.md)

Intercord is an independent project with no affiliation with Discord or Vencord.
