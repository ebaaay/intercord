# External servers for Vencord

For the current sourced storage, clone and Rust-client research, see [external-backend-research.md](external-backend-research.md). This document retains the earlier client-shell and first-release notes.

## What runs locally

I inspected the installed Canary 1.0.1413 desktop core as a read-only ASAR. The running executable path matched this version. The REA static provider was unavailable, so I used a direct archive reader. These are local evidence labels, not REA IDs.

- L1. The SHA-256 of `core.asar` was ea978d2b6657594b635da278e5cf55712163bca232b05cd825b9aa0bed86d91f. In bundle.js, character offsets 192957 and 196544 show the web app endpoint and path combined into URL_TO_LOAD and passed to the main window’s loadURL method.
- L2. In the same archive, mainScreenPreload.js exposes DiscordNative through Electron’s contextBridge. Discord separately documents [local RPC over IPC](https://docs.discord.com/developers/topics/rpc) for integrating apps with the desktop client.
- Conclusion. These observations establish a client shell and local integration layer. They do not reveal the remote authorization code, database implementation, private deployment configuration or abuse controls. No account traffic, credentials or private messages were inspected. This was not a runtime test.

## Published architecture

The dates matter. These are public descriptions of particular systems, not an inventory of the current production fleet.

| Area | Published evidence | Design implication |
|---|---|---|
| Event delivery | [Elixir, 2017](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users) and [Maxjourney, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server) describe guild processes, client sessions and relays for large communities. | Track connections separately from durable membership. Deliver events only to authorized sessions. |
| Messages | [Storage, 2023](https://discord.com/blog/how-discord-stores-trillions-of-messages) describes time buckets per channel, Cassandra to ScyllaDB migration, Rust data services and combining duplicate reads. | Use ordered channel history and opaque cursors across both storage adapters. |
| Search | [Indexing, 2025](https://discord.com/blog/how-discord-indexes-trillions-of-messages) describes Elasticsearch and queued bulk indexing. | Use a shared index fed by committed messages for consistent results across both adapters. Always recheck visibility before returning results, even with a separate index. |
| Voice and video | [WebRTC and SFUs, 2018](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc), [DAVE, 2024](https://discord.com/blog/meet-dave-e2ee-for-audio-video) and the [protocol specification](https://daveprotocol.com/) describe media forwarding and end-to-end encryption using MLS. | An SFU alone does not guarantee E2EE. Intercord's first voice contract chooses audio-only DTLS-SRTP through a self-hosted SFU and records the E2EE boundary in [voice-chat.md](voice-chat.md). |

## Proposed first release

Each host runs an Elixir/Phoenix API and WebSocket gateway with a private Rust storage service backed by MongoDB in the first release. ScyllaDB is the later scale adapter and must pass the shared contract suite before it is advertised. A shared service handles Discord OAuth. See [server discovery and channels](server-design.md) for hosting, storage and forum semantics. This is a design proposal. Discord’s [Gateway](https://docs.discord.com/developers/events/gateway) and [message API](https://docs.discord.com/developers/resources/message) document developer-facing behavior. They are useful references without requiring private Discord endpoints.

Intercord has three deliberate identity layers. Discord's immutable user ID identifies the signed-in person. A host projects that ID as the public Discord-compatible snowflake used by mentions, authors, replies and context menus. The host's membership/session key remains the authorization record and is never accepted as a credential by itself. These layers preserve Discord's visible ID behavior without confusing a public identifier with permission.

1. **Sign in.** Open the trusted login service in the system browser. Use [Discord OAuth2](https://docs.discord.com/developers/topics/oauth2) authorization code flow with identify, S256 PKCE, one-use state bound to the initiating request and an exact registered callback. Resolve the user via `/users/@me` and key the Intercord profile by immutable Discord ID. This profile is an internal record for the Discord account, not a second Intercord credential or a separate signup. Keep Discord credentials at the login service and discard the access token after lookup when no longer needed. No bot membership is required.
2. **Join a host.** Show the exact HTTPS origin before consent. Bind the browser result to the initiating plugin using a single-use exchange and proof of possession of a random verifier. Give the plugin a signed, short-lived assertion restricted to that host. The host checks signature against pinned issuer keys, issuer, audience, expiration and single-use identifier. It checks invites and bans independently before creating a revocable session. A malicious host should gain no credential accepted at another host. Central login creates a shared availability and trust dependency.
3. **Load channels.** GET /v1/channels returns only visible channels. Apply [role and channel rules](https://docs.discord.com/developers/topics/permissions) on the backend. Check community membership, channel ownership and the requested action for each object. Deny unknown actions. Derive the author from the session.
4. **Send and read.** POST /v1/channels/{id}/messages accepts content and a client nonce. Enforce uniqueness per author and channel. Persist a canonical message with its event ID before publishing. Reconcile missed events from durable history using the adapter rules in the hosting design. On retry return the original result for identical content. GET /v1/channels/{id}/messages?before=… uses a bounded page size and checks history access.
5. **Sync.** POST /v1/gateway-ticket creates a one-use short-lived ticket. Authenticate over WSS in the first frame and keep secrets out of URLs. Use heartbeats, session-scoped sequence numbers and bounded replay. Recheck permissions before live delivery and replay. On stale cursors request a fresh snapshot. Invalidate access on logout, ban or role removal.
6. **Protect the client.** Treat external hosts as untrusted. Accept schema-validated data only. Never load remote plugin code or raw HTML. Isolate state and caches by host and account. Avoid automatic external media loads. Use per-user, per-host and per-action quotas, bounded queues, message size limits and redacted logs.

## Acceptance tests before inviting users

| Scenario | Required result |
|---|---|
| Login callback has wrong state, reused code or wrong verifier | No session |
| Host B receives an assertion for host A, or A receives it twice | Reject |
| A member guesses a private channel or attachment ID | No content, search snippets, events or metadata |
| Role removed while connected, then user reconnects | No new private events or replay after revocation |
| Network drops after a committed send and client retries | One durable message, deduplicated in UI |
| Host returns malformed, oversized or executable content | Reject safely without executing it or affecting Discord |
| Restore a backup and revoke all sessions | History recovers and old sessions fail |

These tests are proposed and have not been run. A self-hosted operator can read ordinary server-stored text. If protection from the operator is required, design text E2EE before committing to server-side search, moderation and recovery. Matching a technology stack cannot establish security parity. Review against [OAuth security BCP](https://www.rfc-editor.org/rfc/rfc9700.html) and [OWASP WebSocket guidance](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html), then independently review the implementation.
