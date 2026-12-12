# Intercord

Self-hosted communities accessible from Vencord. The design lets members join by domain, sign in with Discord OAuth and use chat and forums hosted by the community operator.

**Status** — The [Vencord sidebar preview](apps/vencord/README.md) pins external community bookmarks among Discord servers. The code also covers discovery document construction, community selection and storage configuration. Phoenix endpoints, authentication, chat and database drivers are still planned.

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
mix test
cargo test --workspace
```

The TypeScript tests use Node's built-in type stripping. No Discord account, OAuth credentials or running database is required. The discovery selector assumes validated input. Network address checks and response validation must precede real connections.

## Design notes

- [Server discovery, hosting and channel semantics](docs/server-design.md)
- [Backend research, authentication and security acceptance tests](docs/discord-backend.md)

Intercord is an independent project with no affiliation with Discord or Vencord.
